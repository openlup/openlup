import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  RENEWAL_TAX_DEFERRAL_CAP_MS,
  createNativeRenewalCodec,
  createNativeRetryDriver,
  isRenewalTaxDeferralCapExceeded,
  isRenewalTaxQuoteExpired,
  runOneAutomaticSubscriptionRenewal,
  type AutomaticRenewalPolicy,
  type AutomaticRenewalRunDeps,
} from '@openlup/platform/subscriptions';
import type {
  RenewalDue,
  RenewalDynamicTaxPort,
  RenewalDynamicTaxQuote,
  RenewalFrozenSnapshot,
  RenewalReadback,
  RenewalStorePort,
} from '@openlup/platform/subscriptions/contracts';
import type { Pool } from 'pg';
import { formatRenewalReceiptEmail } from '../host/paid-mail.ts';
import { offerCapabilities } from '../host/offer-capabilities.ts';
import { composePurchaseCapabilities } from '../host/purchase-composition.ts';
import { resolveOrderDestinationSubdivision, resolveSubscriptionDestinationForTax, validateSubdivisionCode } from '../host/us-exclusive-tax.ts';
import { configurations } from '../owned/store.config.ts';
import { routes } from '../shared/routes.ts';

const primaryConfig = Object.values(configurations)[0]!;
const primaryProduct = primaryConfig.offer.products[0]!;
const primaryLocale = primaryConfig.market.defaultLocale;
const primarySku = `US-${primaryProduct.sku}`;

function makeBaseNetFixedSnapshot(scheduledAt: string, subscriptionId = randomUUID()): RenewalFrozenSnapshot {
  const codec = createNativeRenewalCodec();
  const activationCycleId = randomUUID();
  const clientId = randomUUID();
  const row: Record<string, unknown> = {
    subscription_id: subscriptionId,
    client_id: clientId,
    cadence_days: 30,
    template_version: 1,
    scheduled_at: scheduledAt,
    next_cycle_number: 1,
    activation_cycle_id: activationCycleId,
    activation_cycle_paid: true,
    paid_cycle_count: 1,
    currency_code: 'USD',
    stock_source_key: `starter-demo:${primaryConfig.id}-us`,
    settlement_channel_key: 'card_gateway',
    authorization_ref: 'provider-event:evt_initial_1',
    payer_account_ref: 'cus_test_1',
    unattended_charge_authorized_at: '2099-11-01T12:00:00.000000Z',
    delivery_admission: 'allowed',
    delivery_block_reason: null,
    purchase_facts: {
      templateId: `starter:${primaryConfig.id}-us`,
      shippingAmountMinor: 500,
      acquisitionRef: null,
      renewalTerms: {
        version: 'native.renewal-terms.v1',
        pricingMode: 'net_fixed',
        shippingTerms: {
          version: 'shipping-threshold.v1',
          currency: 'USD',
          flatMinor: 500,
          freeThresholdMinor: 10_000,
        },
      },
    },
    lines: [{ lineOrdinal: 1, sku: primarySku, quantity: 1, unitAmountMinor: 3900 }],
  };
  return codec.freeze(row, {
    subscriptionId,
    scheduledAt,
    scheduledInstant: Date.parse(scheduledAt),
  });
}

function makeDue(snapshot: RenewalFrozenSnapshot): RenewalDue {
  return {
    subscriptionId: snapshot.subscriptionId,
    scheduledAt: snapshot.scheduledAt,
    scheduledInstant: snapshot.scheduledInstant,
    clientId: snapshot.clientId,
    cadenceDays: snapshot.templateSnapshot.cadenceDays,
    cycle: snapshot.cycle,
    currency: snapshot.pricingSnapshot.currency,
    stockSourceKey: snapshot.stockSourceKey,
    settlementChannelKey: snapshot.settlementChannelKey,
    authorizationRef: snapshot.authorizationRef,
    payerAccountRef: snapshot.payerAccountRef,
    unattendedChargeAuthorizedAt: snapshot.unattendedChargeAuthorizedAt,
    deliveryAdmission: 'allowed',
    deliveryBlockReason: null,
  };
}

function makePolicy(codec: ReturnType<typeof createNativeRenewalCodec>): AutomaticRenewalPolicy {
  return {
    identityKey: due => codec.identity(due as unknown as RenewalFrozenSnapshot),
    classifyFailure: () => 'temporary',
    validateInput: () => {},
    executionInput: (_due, operation, prepared) => ({
      cycleIdempotencyKey: operation.identityKey,
      executionIdempotencyKey: `${operation.identityKey}:initial`,
      externalIdempotencyKey: `${operation.identityKey}:card_gateway`,
      requestFingerprint: operation.operationFingerprint,
      paymentIntentId: prepared.settlementIntentId,
      orderRef: prepared.orderId,
      orderId: prepared.orderId,
      amountMinor: operation.cycleSnapshot.pricingSnapshot.totalAmountMinor,
      currency: operation.cycleSnapshot.pricingSnapshot.currency,
      mode: 'subscription',
      flow: 'off_session',
      clientId: operation.cycleSnapshot.clientId,
      customerRef: operation.cycleSnapshot.payerAccountRef,
      paymentMethodRef: 'pm_card_test_1',
      recurringModel: 'unscheduled',
      payer: null,
    }),
  };
}

function makeReadback(
  snapshot: RenewalFrozenSnapshot,
  identityKey: string,
  state: RenewalReadback['state'] = 'claimed',
): RenewalReadback {
  return {
    contractVersion: 'platform.subscription.renewal.v1',
    subscriptionId: snapshot.subscriptionId,
    scheduledAt: snapshot.scheduledAt,
    scheduledInstant: snapshot.scheduledInstant,
    acquired: true,
    replayed: false,
    reason: state === 'claimed' ? 'claimed' : 'lease_taken_over',
    operationId: randomUUID(),
    identityKey,
    operationFingerprint: snapshot.frozenFingerprint,
    cycle: snapshot.cycle,
    state,
    claimToken: randomUUID(),
    claimGeneration: 1,
    leaseExpiresAt: '2099-12-10T00:00:00.000000Z',
    cycleSnapshot: snapshot,
    externalAttemptRef: null,
    externalAttemptAcknowledgedAt: null,
    terminalOutcome: null,
    terminalReason: null,
    terminalAt: null,
    reservationId: null,
    cycleId: null,
    orderId: null,
    settlementIntentId: null,
  };
}

test('net_fixed renewal codec binds dynamic tax, encodes top-level SQL fields, and round-trips byte-identically', () => {
  const codec = createNativeRenewalCodec();
  const base = makeBaseNetFixedSnapshot('2099-12-01T12:00:00.000Z');
  assert.equal(base.pricingSnapshot.pricingMode, 'net_fixed');
  assert.equal(base.pricingSnapshot.totalAmountMinor, 4400);
  assert.equal(base.pricingSnapshot.taxAmountMinor, undefined);

  const taxCalcId = randomUUID();
  const taxQuote: RenewalDynamicTaxQuote = {
    taxAmountMinor: 319,
    taxCalculationId: taxCalcId,
    taxCalculationRef: 'taxcalc_det_1',
    taxCalculationExpiresAt: '2099-12-01T13:00:00.000Z',
    taxEvidenceDigest: 'a'.repeat(64),
  };
  const taxed = codec.withTax!(base, taxQuote);
  assert.equal(taxed.pricingSnapshot.pricingMode, 'net_fixed');
  assert.equal(taxed.pricingSnapshot.taxAmountMinor, 319);
  assert.equal(taxed.pricingSnapshot.taxCalculationId, taxCalcId);
  assert.equal(taxed.pricingSnapshot.totalAmountMinor, 4719);

  const wire = codec.encode(taxed);
  assert.equal(wire.pricingMode, 'net_fixed');
  assert.equal(wire.taxMinor, 319);
  assert.equal(wire.taxCalculationId, taxCalcId);
  assert.equal(wire.totalAmountMinor, 4719);

  const decoded = codec.decode(wire);
  assert.deepEqual(decoded, taxed);
  assert.deepEqual(codec.encode(decoded), wire);
});

test('tax expiresAt and 72h deferral cap helpers enforce exact boundaries', () => {
  assert.equal(RENEWAL_TAX_DEFERRAL_CAP_MS, 72 * 60 * 60 * 1000);
  assert.equal(isRenewalTaxQuoteExpired('2099-12-01T13:00:00.000Z', '2099-12-01T12:59:59.000Z'), false);
  assert.equal(isRenewalTaxQuoteExpired('2099-12-01T13:00:00.000Z', '2099-12-01T13:00:00.000Z'), true);
  assert.equal(isRenewalTaxQuoteExpired('2099-12-01T13:00:00.000Z', '2099-12-01T13:00:01.000Z'), true);

  const scheduled = Date.parse('2099-12-01T12:00:00.000Z');
  assert.equal(isRenewalTaxDeferralCapExceeded(scheduled, '2099-12-04T12:00:00.000Z'), false);
  assert.equal(isRenewalTaxDeferralCapExceeded(scheduled, '2099-12-04T12:00:01.000Z'), true);
});

test('transient tax unavailability defers within 72h and fails closed past 72h without charging or dunning', async () => {
  const codec = createNativeRenewalCodec();
  const base = makeBaseNetFixedSnapshot('2099-12-01T12:00:00.000Z');
  const due = makeDue(base);
  let claims = 0;
  let charges = 0;
  let dunningCalls = 0;
  let seenEvaluationKey = '';

  const store: RenewalStorePort = {
    transactions: {
      graph: 'native',
      prepare: 'cycle_order_items_settlement_reservation_attempt',
      outcome: 'settlement_outcome_schedule_counter_reservation',
      recovery: 'settlement_cycle_receipt_case_counter',
    },
    listDue: async () => [due],
    buildCycleSnapshots: async () => base,
    readMandateEvidence: async () => ({ authorized: true, authorizationRef: base.authorizationRef, authorizedAt: base.unattendedChargeAuthorizedAt }),
    admitDeliveryAlignment: async () => ({ allowed: true, state: 'aligned', reason: 'allowed' }),
    claimDue: async () => { claims += 1; throw new Error('must not claim when tax is unavailable'); },
    readRenewal: async () => null,
    refuseBeforePayment: async () => { throw new Error('unexpected'); },
  };
  const dynamicTax: RenewalDynamicTaxPort = {
    async quote(input) {
      seenEvaluationKey = input.evaluationKey;
      return { kind: 'unavailable', reason: 'tax_calculation_unavailable' };
    },
  };
  const deps: AutomaticRenewalRunDeps = {
    store,
    inventory: { expireReservations: async () => 0, reserve: async () => ({ reserved: true, replayed: false, reservationId: 'r1', status: 'held', reason: null }) },
    settlement: {
      prepareRenewal: async () => { throw new Error('must not prepare'); },
      acknowledgeExternalAttempt: async () => { throw new Error('must not ack'); },
      recordTerminalOutcome: async () => { throw new Error('must not record'); },
    },
    paymentRails: {
      resolve: () => ({
        execute: async () => { charges += 1; return { status: 'pending', externalAttemptRef: 'pi_1' }; },
        findExternalAttempt: async () => null,
        readOutcome: async () => { throw new Error('unused'); },
      }),
    },
    failureHandoff: {
      handoffFailure: async () => { dunningCalls += 1; return { caseId: 'case-1', replayed: false }; },
    },
    policy: makePolicy(codec),
    dynamicTax,
    withTax: codec.withTax!,
    workerId: 'worker-test',
  };

  // Within 72h cap -> deferred, zero claim/charge/dunning!
  const withinCap = await runOneAutomaticSubscriptionRenewal(deps, due, '2099-12-03T12:00:00.000Z');
  assert.equal(withinCap.status, 'deferred');
  assert.equal(withinCap.reason, 'tax_calculation_unavailable');
  assert.equal(seenEvaluationKey, codec.identity(base));
  assert.equal(claims, 0);
  assert.equal(charges, 0);
  assert.equal(dunningCalls, 0);

  // Past 72h cap -> fail closed (refused), zero charge/dunning!
  const pastCap = await runOneAutomaticSubscriptionRenewal(deps, due, '2099-12-04T12:00:01.000Z');
  assert.equal(pastCap.status, 'refused');
  assert.equal(pastCap.reason, 'tax_deferral_cap_exceeded');
  assert.equal(claims, 0);
  assert.equal(charges, 0);
  assert.equal(dunningCalls, 0);
});

test('non-terminal net_fixed cycle_snapshot is reused verbatim on retry and guarded by expiresAt without duplicate tax quote or dunning', async () => {
  const codec = createNativeRenewalCodec();
  const base = makeBaseNetFixedSnapshot('2099-12-01T12:00:00.000Z');
  const taxed = codec.withTax!(base, {
    taxAmountMinor: 319,
    taxCalculationId: randomUUID(),
    taxCalculationRef: 'taxcalc_det_reuse',
    taxCalculationExpiresAt: '2099-12-01T13:00:00.000Z',
    taxEvidenceDigest: 'b'.repeat(64),
  });
  const due = makeDue(taxed);
  const identityKey = codec.identity(taxed);
  const claimedRow = makeReadback(taxed, identityKey, 'claimed');

  let quoteCalls = 0;
  let prepareCalls = 0;
  let refusedBeforePaymentReason: string | null = null;
  let dunningCalls = 0;
  const claimedFingerprints: string[] = [];

  const store: RenewalStorePort = {
    transactions: {
      graph: 'native',
      prepare: 'cycle_order_items_settlement_reservation_attempt',
      outcome: 'settlement_outcome_schedule_counter_reservation',
      recovery: 'settlement_cycle_receipt_case_counter',
    },
    listDue: async () => [due],
    buildCycleSnapshots: async () => taxed,
    readMandateEvidence: async () => ({ authorized: true, authorizationRef: taxed.authorizationRef, authorizedAt: taxed.unattendedChargeAuthorizedAt }),
    admitDeliveryAlignment: async () => ({ allowed: true, state: 'aligned', reason: 'allowed' }),
    claimDue: async ({ snapshot }) => {
      claimedFingerprints.push(snapshot.frozenFingerprint);
      return claimedRow;
    },
    readRenewal: async () => claimedRow,
    refuseBeforePayment: async ({ reason }) => {
      refusedBeforePaymentReason = reason;
      return { ...claimedRow, state: 'refused', terminalOutcome: 'refused', terminalReason: reason };
    },
  };
  const deps: AutomaticRenewalRunDeps = {
    store,
    inventory: { expireReservations: async () => 0, reserve: async () => ({ reserved: true, replayed: false, reservationId: 'r1', status: 'held', reason: null }) },
    settlement: {
      prepareRenewal: async () => { prepareCalls += 1; throw new Error('must not prepare expired tax'); },
      acknowledgeExternalAttempt: async () => claimedRow,
      recordTerminalOutcome: async () => claimedRow,
    },
    paymentRails: {
      resolve: () => ({
        execute: async () => { throw new Error('must not charge expired tax'); },
        findExternalAttempt: async () => null,
        readOutcome: async () => { throw new Error('unused'); },
      }),
    },
    failureHandoff: {
      handoffFailure: async () => { dunningCalls += 1; return { caseId: 'case-1', replayed: false }; },
    },
    policy: makePolicy(codec),
    dynamicTax: {
      async quote() {
        quoteCalls += 1;
        return { kind: 'unavailable', reason: 'must_not_requote_existing_snapshot' };
      },
    },
    withTax: codec.withTax!,
    workerId: 'worker-test',
  };

  // Expired taxCalculationExpiresAt within 72h -> reuses snapshot (0 requotes), defers before prepare/charge, 0 dunning!
  const deferredExpired = await runOneAutomaticSubscriptionRenewal(deps, due, '2099-12-01T14:00:00.000Z');
  assert.equal(deferredExpired.status, 'deferred');
  assert.equal(deferredExpired.reason, 'tax_calculation_expired');
  assert.equal(quoteCalls, 0);
  assert.equal(prepareCalls, 0);
  assert.equal(dunningCalls, 0);
  assert.deepEqual(claimedFingerprints, [taxed.frozenFingerprint]);

  // Expired taxCalculationExpiresAt past 72h -> refuses before payment with tax_deferral_cap_exceeded, 0 dunning!
  const refusedPastCap = await runOneAutomaticSubscriptionRenewal(deps, due, '2099-12-04T12:05:00.000Z');
  assert.equal(refusedPastCap.status, 'refused');
  assert.equal(refusedPastCap.reason, 'tax_deferral_cap_exceeded');
  assert.equal(refusedBeforePaymentReason, 'tax_deferral_cap_exceeded');
  assert.equal(quoteCalls, 0);
  assert.equal(prepareCalls, 0);
  assert.equal(dunningCalls, 0);
});

test('undelivered predecessor blocks net_fixed renewal before dynamic tax quote or claim (subscription invariant)', async () => {
  const codec = createNativeRenewalCodec();
  const base = makeBaseNetFixedSnapshot('2099-12-01T12:00:00.000Z');
  const due = makeDue(base);
  let quoteCalls = 0;
  let claimCalls = 0;

  const deps: AutomaticRenewalRunDeps = {
    store: {
      transactions: {
        graph: 'native',
        prepare: 'cycle_order_items_settlement_reservation_attempt',
        outcome: 'settlement_outcome_schedule_counter_reservation',
        recovery: 'settlement_cycle_receipt_case_counter',
      },
      listDue: async () => [due],
      buildCycleSnapshots: async () => base,
      readMandateEvidence: async () => ({ authorized: true, authorizationRef: base.authorizationRef, authorizedAt: base.unattendedChargeAuthorizedAt }),
      admitDeliveryAlignment: async () => ({ allowed: false, state: 'awaiting_delivery', reason: 'delivery_alignment_protected', deferred: true }),
      claimDue: async () => { claimCalls += 1; throw new Error('must not claim'); },
      readRenewal: async () => null,
      refuseBeforePayment: async () => { throw new Error('must not refuse'); },
    },
    inventory: { expireReservations: async () => 0, reserve: async () => ({ reserved: true, replayed: false, reservationId: 'r1', status: 'held', reason: null }) },
    settlement: {
      prepareRenewal: async () => { throw new Error('must not prepare'); },
      acknowledgeExternalAttempt: async () => { throw new Error('must not ack'); },
      recordTerminalOutcome: async () => { throw new Error('must not record'); },
    },
    paymentRails: { resolve: () => null },
    failureHandoff: { handoffFailure: async () => { throw new Error('must not open dunning'); } },
    policy: makePolicy(codec),
    dynamicTax: {
      async quote() {
        quoteCalls += 1;
        return { kind: 'unavailable', reason: 'should_not_run' };
      },
    },
    withTax: codec.withTax!,
    workerId: 'worker-test',
  };

  const result = await runOneAutomaticSubscriptionRenewal(deps, due, '2099-12-01T12:05:00.000Z');
  assert.equal(result.status, 'deferred');
  assert.equal(result.reason, 'delivery_alignment_protected');
  assert.equal(quoteCalls, 0);
  assert.equal(claimCalls, 0);
});

test('failed net_fixed off-session charge records terminal refusal with zero dunning handoff', async () => {
  const codec = createNativeRenewalCodec();
  const base = makeBaseNetFixedSnapshot('2099-12-01T12:00:00.000Z');
  const taxed = codec.withTax!(base, {
    taxAmountMinor: 319,
    taxCalculationId: randomUUID(),
    taxCalculationRef: 'taxcalc_det_fail',
    taxCalculationExpiresAt: '2099-12-01T13:00:00.000Z',
    taxEvidenceDigest: 'c'.repeat(64),
  });
  const due = makeDue(taxed);
  const identityKey = codec.identity(taxed);
  const claimedRow = makeReadback(taxed, identityKey, 'claimed');
  let dunningCalls = 0;
  let recordedOutcome: string | null = null;

  const deps: AutomaticRenewalRunDeps = {
    store: {
      transactions: {
        graph: 'native',
        prepare: 'cycle_order_items_settlement_reservation_attempt',
        outcome: 'settlement_outcome_schedule_counter_reservation',
        recovery: 'settlement_cycle_receipt_case_counter',
      },
      listDue: async () => [due],
      buildCycleSnapshots: async () => taxed,
      readMandateEvidence: async () => ({ authorized: true, authorizationRef: taxed.authorizationRef, authorizedAt: taxed.unattendedChargeAuthorizedAt }),
      admitDeliveryAlignment: async () => ({ allowed: true, state: 'aligned', reason: 'allowed' }),
      claimDue: async () => claimedRow,
      readRenewal: async () => claimedRow,
      refuseBeforePayment: async () => claimedRow,
    },
    inventory: { expireReservations: async () => 0, reserve: async () => ({ reserved: true, replayed: false, reservationId: 'r1', status: 'held', reason: null }) },
    settlement: {
      prepareRenewal: async () => ({
        contractVersion: 'platform.subscription.renewal.v1',
        replayed: false,
        operationId: claimedRow.operationId,
        operationFingerprint: claimedRow.operationFingerprint,
        cycleId: randomUUID(),
        orderId: randomUUID(),
        settlementIntentId: randomUUID(),
        state: 'attempt_prepared',
      }),
      acknowledgeExternalAttempt: async () => claimedRow,
      recordTerminalOutcome: async ({ outcome }) => {
        recordedOutcome = outcome;
        return { ...claimedRow, state: 'refused', terminalOutcome: 'refused' };
      },
    },
    paymentRails: {
      resolve: () => ({
        execute: async () => ({
          status: 'failed',
          externalAttemptRef: 'pi_failed_1',
          failure: { reason: 'card_declined', failureClass: 'insufficient_funds' },
        }),
        findExternalAttempt: async () => null,
        readOutcome: async () => { throw new Error('unused'); },
      }),
    },
    failureHandoff: {
      handoffFailure: async () => { dunningCalls += 1; return { caseId: 'case-1', replayed: false }; },
    },
    policy: makePolicy(codec),
    withTax: codec.withTax!,
    workerId: 'worker-test',
  };

  const result = await runOneAutomaticSubscriptionRenewal(deps, due, '2099-12-01T12:05:00.000Z');
  assert.equal(result.status, 'refused');
  assert.equal(result.reason, 'card_declined');
  assert.equal(recordedOutcome, 'refused');
  assert.equal(dunningCalls, 0);
});

test('a child address update leaves the original state on its frozen order and sibling', async () => {
  const child = randomUUID(), sibling = randomUUID(), frozenOrder = randomUUID();
  const original = randomUUID(), changed = randomUUID();
  const db = {
    async query(sql: string, values?: unknown[]) {
      const [owner, destinationId] = values ?? [];
      if (sql.startsWith('SELECT public.commerce_read_destination')) {
        return { rows: [{ destination: { destinationId: owner === child ? changed : original, address: { country: 'US' } } }] };
      }
      if (sql.includes('subscription_events')) {
        return { rows: owner === child && destinationId === changed ? [{ subdivision_code: 'NY' }] : [] };
      }
      assert.equal(destinationId, original);
      return { rows: [{ subdivision_code: 'CA' }] };
    },
  };
  assert.equal((await resolveSubscriptionDestinationForTax(db, child))?.subdivisionCode, 'NY');
  assert.equal((await resolveSubscriptionDestinationForTax(db, sibling))?.subdivisionCode, 'CA');
  assert.equal(await resolveOrderDestinationSubdivision(db, frozenOrder, child), 'CA');
});

test('subscription.address subdivisionCode validation requires valid US state code and keeps non-US optional', () => {
  assert.deepEqual(validateSubdivisionCode('US', 'ny'), { ok: true, value: 'NY' });
  assert.deepEqual(validateSubdivisionCode('US', 'CA'), { ok: true, value: 'CA' });
  assert.deepEqual(validateSubdivisionCode('US', 'US-CA'), { ok: true, value: 'US-CA' });
  assert.deepEqual(validateSubdivisionCode('US', ''), { ok: false });
  assert.deepEqual(validateSubdivisionCode('US', undefined), { ok: false });
  assert.deepEqual(validateSubdivisionCode('US', 'INVALID STATE!!'), { ok: false });
  assert.deepEqual(validateSubdivisionCode('DE', undefined), { ok: true });
  assert.deepEqual(validateSubdivisionCode('DE', ''), { ok: true });
});

test('per-charge renewal receipt renders subtotal, shipping, dynamic sales tax, next cycle date, and 1-click cancel link', () => {
  const subscriptionId = randomUUID();
  const orderId = `order_${randomUUID()}`;
  const paidCopy = primaryConfig.renewal.notices.copy[primaryLocale].paid;
  const formatted = formatRenewalReceiptEmail({
    locale: primaryLocale,
    orderId,
    subscriptionId,
    cadenceDays: 30,
    items: [{ name: primaryProduct.name[primaryLocale], quantity: 1, lineTotalLabel: '$39.00' }],
    subtotalLabel: '$39.00',
    discountLabel: null,
    shippingLabel: '$5.00',
    taxLabel: '$3.19',
    subdivisionCode: 'CA',
    totalLabel: '$47.19',
    nextCycleAt: '2100-01-01T12:00:00.000000Z',
    publicOrigin: 'http://127.0.0.1:4319',
    copy: paidCopy,
  });

  assert.match(formatted.subject, /renewal receipt|odnowienia subskrypcji/i);
  assert.match(formatted.body, /30/);
  assert.match(formatted.body, /\$39\.00/);
  assert.match(formatted.body, /\$5\.00/);
  assert.match(formatted.body, /(Sales tax|Podatek) \(CA\): \$3\.19/);
  assert.match(formatted.body, /\$47\.19/);
  assert.match(formatted.body, /2100-01-01T12:00:00\.000000Z/);
  assert.match(formatted.body, new RegExp(`${routes.account[primaryLocale].replace('/', '\\/')}\\?sub=${subscriptionId}#subscriptions`));
});

test('isRenewalTaxDeferralCapExceeded fails closed on NaN, non-finite inputs, and invalid timestamps', () => {
  const scheduled = Date.parse('2099-12-01T12:00:00.000Z');
  assert.equal(isRenewalTaxDeferralCapExceeded(Number.NaN, '2099-12-01T12:00:00.000Z'), true);
  assert.equal(isRenewalTaxDeferralCapExceeded(Number.POSITIVE_INFINITY, '2099-12-01T12:00:00.000Z'), true);
  assert.equal(isRenewalTaxDeferralCapExceeded(scheduled, 'not-a-timestamp'), true);
  assert.equal(isRenewalTaxDeferralCapExceeded(scheduled, '2099-12-01T12:00:00.000Z', Number.NaN), true);
  assert.equal(isRenewalTaxDeferralCapExceeded(scheduled, '2099-12-01T12:00:00.000Z', Number.POSITIVE_INFINITY), true);
});

test('codec.withTax rejects taxAmountMinor > 2_147_483_647 and clears prior taxCalculationId when omitted', () => {
  const codec = createNativeRenewalCodec();
  const base = makeBaseNetFixedSnapshot('2099-12-01T12:00:00.000Z');

  assert.throws(() => {
    codec.withTax!(base, {
      taxAmountMinor: 2_147_483_648,
      taxCalculationRef: 'taxcalc_overflow',
      taxCalculationExpiresAt: '2099-12-01T13:00:00.000Z',
      taxEvidenceDigest: 'd'.repeat(64),
    });
  });

  const firstCalcId = randomUUID();
  const withCalcId = codec.withTax!(base, {
    taxAmountMinor: 319,
    taxCalculationId: firstCalcId,
    taxCalculationRef: 'taxcalc_with_id',
    taxCalculationExpiresAt: '2099-12-01T13:00:00.000Z',
    taxEvidenceDigest: 'e'.repeat(64),
  });
  assert.equal(withCalcId.pricingSnapshot.taxCalculationId, firstCalcId);
  assert.equal(codec.encode(withCalcId).taxCalculationId, firstCalcId);

  const withoutCalcId = codec.withTax!(withCalcId, {
    taxAmountMinor: 350,
    taxCalculationRef: 'taxcalc_without_id',
    taxCalculationExpiresAt: '2099-12-01T13:30:00.000Z',
    taxEvidenceDigest: 'f'.repeat(64),
  });
  assert.equal(withoutCalcId.pricingSnapshot.taxCalculationId, undefined);
  assert.equal(withoutCalcId.pricingSnapshot.taxAmountMinor, 350);
  assert.equal(withoutCalcId.pricingSnapshot.totalAmountMinor, 4750);
  const encoded = codec.encode(withoutCalcId);
  assert.equal(Object.hasOwn(encoded, 'taxCalculationId'), false);
  assert.deepEqual(codec.decode(encoded), withoutCalcId);
});

test('createNativeRetryDriver filters out and skips net_fixed retry rows without executing or propagating dunning', async () => {
  const codec = createNativeRenewalCodec();
  const base = makeBaseNetFixedSnapshot('2099-12-01T12:00:00.000Z');
  const taxed = codec.withTax!(base, {
    taxAmountMinor: 319,
    taxCalculationId: randomUUID(),
    taxCalculationRef: 'taxcalc_retry_skip',
    taxCalculationExpiresAt: '2099-12-01T13:00:00.000Z',
    taxEvidenceDigest: 'a'.repeat(64),
  });
  const encodedSnapshot = codec.encode(taxed);
  const config = structuredClone(primaryConfig);
  config.purchase.taxBasis = 'tax_exclusive';
  config.renewal.enabled = true;
  const { recovery } = offerCapabilities(config);
  assert.equal(recovery.eligibility, 'manual');
  assert.equal(recovery.reason, 'net_fixed_excluded');
  let seenSql = '';
  let txCalls = 0;
  let executeCalls = 0;
  let readOutcomeCalls = 0;

  const driver = createNativeRetryDriver({
    executor: {
      async query(sql) {
        seenSql = sql;
        // Even if a net_fixed row were returned from storage, the driver's decode guard must skip it.
        return {
          rows: [{
            renewal_operation_id: randomUUID(),
            cycle_snapshot: encodedSnapshot,
            failure_propagation_pending: true,
            failure_key: 'evt_fail_1',
            failure_input: { attemptSequence: 1 },
          }],
        };
      },
    },
    withTransaction: async () => {
      txCalls += 1;
      throw new Error('must not propagate failure or open dunning for net_fixed');
    },
    decode: codec.decode,
    readFrozenMandate: async () => {
      throw new Error('must not read mandate for net_fixed retry');
    },
    retryInput: () => {
      throw new Error('must not construct retry input for net_fixed');
    },
    validateInput: () => {},
    payments: {
      execute: async () => {
        executeCalls += 1;
        throw new Error('must not execute retry for net_fixed');
      },
      readOutcome: async () => {
        readOutcomeCalls += 1;
        throw new Error('must not read outcome for net_fixed retry');
      },
    },
    failureTemplate: 'dunning-template',
    recoveredTemplate: 'recovered-template',
    recoveryPath: '/account',
    classifyFailure: () => 'insufficient_funds',
  });

  const results = await driver.run('2099-12-03T12:00:00.000Z', 10);
  assert.deepEqual(results, []);
  assert.match(seenSql, /pricingMode','gross_fixed'\)<>'net_fixed'/);
  assert.equal(txCalls, 0);
  assert.equal(executeCalls, 0);
  assert.equal(readOutcomeCalls, 0);
});

test('subscription.address refuses non-US replay adding or dropping subdivisionCode without inserting new events', async () => {
  const subscriptionId = randomUUID();
  const clientId = randomUUID();
  const principalId = randomUUID();
  const destinationId = randomUUID();
  const events = new Map<string, { subdivision_code: string; future_destination_id: string }>();
  const txLog: string[] = [];
  let changeCalls = 0;
  let insertCalls = 0;

  const query = async (sql: string, values?: unknown[]) => {
    if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK') {
      txLog.push(sql);
      return { rows: [] };
    }
    if (sql.includes('subscription_change_shipping_destination')) {
      changeCalls += 1;
      const replayed = changeCalls > 1;
      return {
        rows: [{
          result: {
            outcome: 'applied',
            appliesFrom: 'next_parcel',
            replayed,
            futureDestinationId: destinationId,
            currentParcel: { outcome: 'skipped', reason: null, orderId: null, shipmentId: null, destinationId: null },
          },
        }],
      };
    }
    if (sql.includes('INSERT INTO public.subscription_events')) {
      insertCalls += 1;
      const idempotencyKey = String(values?.[1] ?? '');
      const payload = JSON.parse(String(values?.[2] ?? '{}')) as { subdivisionCode: string; futureDestinationId: string };
      events.set(idempotencyKey, {
        subdivision_code: payload.subdivisionCode,
        future_destination_id: payload.futureDestinationId,
      });
      return { rows: [] };
    }
    if (sql.includes('FROM public.subscription_events')) {
      const idempotencyKey = String(values?.[1] ?? '');
      const existing = events.get(idempotencyKey);
      return { rows: existing ? [existing] : [] };
    }
    if (sql.includes('FROM public.subscriptions')) {
      return { rows: [{ template_version: 1 }] };
    }
    return { rows: [] };
  };

  const fakeDb = {
    query,
    async connect() {
      return { query, release() {} };
    },
  } as unknown as Pool;

  const actions = composePurchaseCapabilities(
    fakeDb,
    {} as never,
    undefined,
    {} as never,
  );
  const nonUsConfig = {
    ...primaryConfig,
    market: { ...primaryConfig.market, country: 'DE' },
  };
  const baseContext = {
    config: nonUsConfig,
    commandKey: 'idem-nonus-replay-1',
    origin: 'http://127.0.0.1:4100',
    actor: {
      customerRef: clientId,
      principalRef: principalId,
      requesterKey: 'req-1',
    },
  };
  const context = baseContext as unknown as Parameters<NonNullable<typeof actions['subscription.address']>>[1];
  const basePayload = {
    subscriptionRef: subscriptionId,
    recipientName: 'Example Buyer',
    line1: '10 Example Way',
    postalCode: '10115',
    city: 'Example City',
    phone: '+49000000000',
    countryCode: 'DE',
  };

  // 1. Fresh non-US address update without subdivisionCode commits with 0 subdivision events.
  const first = await actions['subscription.address']!(basePayload, context);
  assert.equal(first.ok, true);
  assert.equal(insertCalls, 0);
  assert.equal(events.size, 0);
  assert.equal(txLog.at(-1), 'COMMIT');

  // 2. Replay with identical key and extra subdivisionCode='BY' MUST conflict, ROLLBACK, and insert 0 events.
  const extraSubReplay = await actions['subscription.address']!({ ...basePayload, subdivisionCode: 'BY' }, context);
  assert.deepEqual(extraSubReplay, { ok: false, code: 'starter_command_conflict' });
  assert.equal(insertCalls, 0);
  assert.equal(events.size, 0);
  assert.equal(txLog.at(-1), 'ROLLBACK');

  // 3. Exact replay without subdivisionCode succeeds cleanly.
  const exactReplay = await actions['subscription.address']!(basePayload, context);
  assert.equal(exactReplay.ok, true);
  assert.equal(insertCalls, 0);
  assert.equal(txLog.at(-1), 'COMMIT');

  // 4. Fresh non-US address update WITH subdivisionCode='BY' followed by replay omitting it MUST conflict.
  changeCalls = 0;
  const ctxWithSub = {
    ...baseContext,
    commandKey: 'idem-nonus-replay-2',
  } as unknown as Parameters<NonNullable<typeof actions['subscription.address']>>[1];
  const withSubFirst = await actions['subscription.address']!({ ...basePayload, subdivisionCode: 'BY' }, ctxWithSub);
  assert.equal(withSubFirst.ok, true);
  assert.equal(insertCalls, 1);
  assert.equal(events.size, 1);

  const missingSubReplay = await actions['subscription.address']!(basePayload, ctxWithSub);
  assert.deepEqual(missingSubReplay, { ok: false, code: 'starter_command_conflict' });
  assert.equal(txLog.at(-1), 'ROLLBACK');
});
