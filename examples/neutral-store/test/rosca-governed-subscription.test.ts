import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GOVERNED_US_CADENCE_DAYS,
  MAX_SUBSCRIPTION_DISCLOSURE_BYTES,
  GovernedSubscriptionPolicyError,
  assertGovernedSubscriptionOffer,
  assertSubscriptionDisclosure,
  assertActiveSubscriptionRepriceAllowed,
} from '@openlup/platform/subscriptions';
import { buildRoscaDisclosure, MAX_DISCLOSURE_BYTES, utf8ByteLength } from '../shared/rosca-disclosure.ts';
import { createLifecycleNoticeHost } from '../host/lifecycle-notices.ts';
import { createPrivateCapture } from '../host/private-capture.ts';
import { createNoticeArtifacts } from '../host/notice-artifact.ts';
import { configurations } from '../owned/store.config.ts';

test('O-19/D07 guard admits strictly {28, 30, 56, 60} day cadences and rejects invalid cadences and trial/intro offers', () => {
  assert.deepEqual([...GOVERNED_US_CADENCE_DAYS], [28, 30, 56, 60]);
  for (const cadenceDays of [28, 30, 56, 60]) {
    assert.doesNotThrow(() => assertGovernedSubscriptionOffer({ pricingMode: 'net_fixed', cadenceDays }));
  }
  for (const invalid of [7, 14, 21, 45, 90]) {
    assert.throws(
      () => assertGovernedSubscriptionOffer({ pricingMode: 'net_fixed', cadenceDays: invalid }),
      (error: unknown) => error instanceof GovernedSubscriptionPolicyError && error.code === 'subscription_cadence_not_permitted',
    );
  }
  for (const offer of [
    { pricingMode: 'net_fixed' as const, cadenceDays: 30, hasTrial: true },
    { pricingMode: 'net_fixed' as const, cadenceDays: 30, hasIntroOffer: true },
    { pricingMode: 'net_fixed' as const, cadenceDays: 30, hasAcquisitionTerms: true },
    { pricingMode: 'net_fixed' as const, cadenceDays: 30, delivery2DiscountBps: 500 },
  ]) {
    assert.throws(
      () => assertGovernedSubscriptionOffer(offer),
      (error: unknown) => error instanceof GovernedSubscriptionPolicyError && error.code === 'subscription_intro_or_trial_unsupported',
    );
  }
  assert.throws(
    () => assertActiveSubscriptionRepriceAllowed({ pricingMode: 'net_fixed', actorKind: 'operator', hasFreshCustomerAcceptance: true }),
    (error: unknown) => error instanceof GovernedSubscriptionPolicyError && error.code === 'subscription_active_reprice_forbidden',
  );
  assert.doesNotThrow(() => assertActiveSubscriptionRepriceAllowed({
    pricingMode: 'net_fixed',
    actorKind: 'customer',
    hasFreshCustomerAcceptance: true,
  }));
});

test('ROSCA/ARL disclosure helper builds compliant inline text and enforces 1..65536 UTF-8 byte bounds', () => {
  const base = Object.values(configurations)[0]!;
  const locale = base.market.defaultLocale;
  const sku = base.offer.products[0]!.sku;
  const input = {
    quote: {
      lines: [{ sku, quantity: 1, baseUnitMinor: 4000, unitMinor: 3400, lineMinor: 3400 }],
      subtotalMinor: 3400,
      discountMinor: 0,
      modeDiscountMinor: 600,
      shippingMinor: 500,
      taxMinor: 346,
      taxIncluded: false,
      totalMinor: 4246,
      currency: 'USD',
      mode: 'subscription' as const,
      cadenceDays: 30,
    },
    locale,
    legalRevision: '2026-01-us',
    money: (minor: number) => `$${(minor / 100).toFixed(2)}`,
    cancelPath: '/account#subscriptions',
  };
  const disclosure = buildRoscaDisclosure(input);
  assert.equal(disclosure.pricingMode, 'net_fixed');
  assert.equal(disclosure.cadenceDays, 30);
  assert.equal(disclosure.disclosureVersion, 'rosca-arl-v1:2026-01-us');
  assert.equal(disclosure.byteLength, utf8ByteLength(disclosure.renderedDisclosure));
  assert.ok(disclosure.byteLength >= 1 && disclosure.byteLength <= MAX_DISCLOSURE_BYTES);
  assert.match(disclosure.renderedDisclosure, /30/);
  assert.match(disclosure.renderedDisclosure, /\$34\.00/);
  assert.match(disclosure.renderedDisclosure, /\$5\.00/);
  assert.match(disclosure.renderedDisclosure, /sales tax|podatek/i);
  assert.match(disclosure.renderedDisclosure, /\/account#subscriptions/);
  for (const supplied of [1123, 0]) {
    const revised = buildRoscaDisclosure({ ...input, quote: { ...input.quote, productPayableMinor: supplied } });
    assert.ok(revised.renderedDisclosure.includes(input.money(supplied)));
    assert.doesNotMatch(revised.renderedDisclosure, /\$34\.00/);
  }

  assert.equal(
    assertSubscriptionDisclosure({
      disclosureVersion: disclosure.disclosureVersion,
      renderedDisclosure: disclosure.renderedDisclosure,
    }).byteLength,
    disclosure.byteLength,
  );
  assert.throws(
    () => assertSubscriptionDisclosure({ disclosureVersion: 'v1', renderedDisclosure: '' }),
    (error: unknown) => error instanceof GovernedSubscriptionPolicyError && error.code === 'subscription_disclosure_required',
  );
  assert.throws(
    () => assertSubscriptionDisclosure({ disclosureVersion: 'v1', renderedDisclosure: 'x'.repeat(MAX_SUBSCRIPTION_DISCLOSURE_BYTES + 1) }),
    (error: unknown) => error instanceof GovernedSubscriptionPolicyError && error.code === 'subscription_disclosure_too_large',
  );
  assert.throws(
    () => assertSubscriptionDisclosure({
      disclosureVersion: 'rosca-arl-v1:stale',
      renderedDisclosure: disclosure.renderedDisclosure,
      expectedVersion: disclosure.disclosureVersion,
      allowedDisclosures: [disclosure.renderedDisclosure],
    }),
    (error: unknown) => error instanceof GovernedSubscriptionPolicyError && error.code === 'subscription_disclosure_mismatch',
  );
  assert.throws(
    () => assertSubscriptionDisclosure({
      disclosureVersion: disclosure.disclosureVersion,
      renderedDisclosure: disclosure.renderedDisclosure.replace('$34.00', '$1.00'),
      expectedVersion: disclosure.disclosureVersion,
      allowedDisclosures: [disclosure.renderedDisclosure],
    }),
    (error: unknown) => error instanceof GovernedSubscriptionPolicyError && error.code === 'subscription_disclosure_mismatch',
  );
});

test('lifecycle-notices renders enrollment confirmation and cancellation confirmation emails to starter mailbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'starter-lifecycle-notices-'));
  try {
    const base = structuredClone(Object.values(configurations)[0]!);
    const locale = base.market.defaultLocale;
    const usConfig = {
      ...base,
      market: { ...base.market, country: 'US', currency: 'USD', timezone: 'America/New_York' },
      renewal: {
        ...base.renewal,
        notices: {
          ...base.renewal.notices,
          locale,
          countryLocales: { US: locale },
        },
      },
      purchase: { ...base.purchase, taxBasis: 'tax_exclusive' as const },
    };
    const capture = createPrivateCapture(dir);
    const artifacts = createNoticeArtifacts(capture);
    const receiptsMap = new Map<string, { state: 'accepted' | 'failed'; deliveryReference: string | null }>();
    const subscriptionId = randomUUID();
    const clientId = randomUUID();

    const host = createLifecycleNoticeHost({
      config: usConfig,
      publicOrigin: 'http://127.0.0.1:4319',
      capture,
      receipts: {
        async beginDelivery() { return { outcome: 'claimed' as const }; },
        async completeDelivery(command: { idempotencyKey: string }, outcome: { state: 'accepted' | 'failed'; deliveryReference: string | null }) {
          receiptsMap.set(command.idempotencyKey, outcome);
        },
        async readReceipt(key: string) {
          return receiptsMap.get(key) ?? null;
        },
      } as never,
      async withTransaction(work) {
        return work({
          async query(sql) {
            if (sql.includes('SELECT status FROM public.subscriptions')) {
              return { rows: [{ status: currentStatus }] };
            }
            return { rows: [] };
          },
        });
      },
    });

    // 1. Enrollment confirmation email ('subscription.created')
    let currentStatus = 'active';
    const createdKey = `subscription-notice:event:${randomUUID()}`;
    const createdNoticeId = randomUUID();
    const createdBound = await host.bind(
      {
        id: createdNoticeId,
        messageKey: createdKey,
        source: 'event',
        subscriptionId,
        clientId,
        kind: 'subscription.created',
        templateSlug: 'subscription-welcome',
        payload: { nextCycleAt: '2099-12-31T12:00:00.000000Z', enrollmentCharge: { amountMinor: 3900, currency: 'USD', shippingMinor: 500,
          taxPending: true, cadenceDays: 30, regularAmountMinor: 4500, regularCadenceDays: 45 } },
        recoveryUrlPath: null,
      },
      { email: 'subscriber@example.test', firstName: 'Alex', country: 'US' },
    );
    assert.equal(createdBound.recipientReference, `client:${clientId}`);
    const createdArtifact = await artifacts.read(createdKey);
    assert.ok(createdArtifact);
    assert.equal(createdArtifact.kind, 'subscription.created');
    assert.equal(createdArtifact.subject, { pl: 'Potwierdzenie subskrypcji', en: 'Subscription enrollment confirmation' }[locale]);
    assert.match(createdArtifact.body, /30/);
    assert.match(createdArtifact.body, /(?:Next charge: \$39\.00 plus tax|Następna płatność: 39,00\sUSD plus podatek)/);
    assert.match(createdArtifact.body, /(?:Shipping included: \$5\.00|W tym dostawa: 5,00\sUSD)/);
    assert.match(createdArtifact.body, /(?:third delivery: \$45\.00 plus tax every 45 days|trzeciej dostawy: 45,00\sUSD plus podatek co 45 dni)/);
    assert.match(createdArtifact.body, /December 31, 2099|31 grudnia 2099/);
    assert.match(createdArtifact.body, /applicable sales tax|podatek/i);
    assert.match(createdArtifact.body, new RegExp(`\\?sub=${subscriptionId}#subscriptions`));

    // 2. Cancellation confirmation email ('subscription.cancelled')
    currentStatus = 'cancelled';
    const cancelledKey = `subscription-notice:event:${randomUUID()}`;
    const cancelledNoticeId = randomUUID();
    const cancelledBound = await host.bind(
      {
        id: cancelledNoticeId,
        messageKey: cancelledKey,
        source: 'event',
        subscriptionId,
        clientId,
        kind: 'subscription.cancelled',
        templateSlug: 'subscription-cancelled',
        payload: {},
        recoveryUrlPath: null,
      },
      { email: 'subscriber@example.test', firstName: 'Alex', country: 'US' },
    );
    assert.equal(cancelledBound.recipientReference, `client:${clientId}`);
    const cancelledArtifact = await artifacts.read(cancelledKey);
    assert.ok(cancelledArtifact);
    assert.equal(cancelledArtifact.kind, 'subscription.cancelled');
    assert.equal(cancelledArtifact.subject, { pl: 'Potwierdzenie anulowania subskrypcji', en: 'Subscription cancellation confirmation' }[locale]);
    assert.match(cancelledArtifact.body, new RegExp(subscriptionId));
    assert.match(cancelledArtifact.body, /cancelled/i);
    assert.match(cancelledArtifact.body, /no further recurring charges|żadne kolejne opłaty cykliczne/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
