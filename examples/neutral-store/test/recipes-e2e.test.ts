import assert from 'node:assert/strict';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ACQUISITION_TERMS_CAPABILITY,
  createDbBackedCommerceQuotePort,
  type AcquisitionQuoteRequest,
  type QuoteShippingPromotionInput,
} from '@openlup/platform/pricing';
import {
  createQuoteAutomaticPromotions,
  createQuotePromoDiscounts,
  createQuotePromotionCodeAdjustments,
  createQuotePromotionV2,
  type CommercePromoDataPort,
  type QuoteShippingPromotionsDeps,
} from '@openlup/platform/promotions';
import {
  CARRIER_RATE_QUOTE_CONTRACT_VERSION,
  sortCarrierRateOptions,
  validateCarrierRateRequestAgainstCapabilities,
  type CarrierRateCapabilities,
  type CarrierRateQuotePort,
} from '@openlup/platform/shipping';
import type {
  PaymentAdapter,
  PaymentAdapterCapabilities,
  TransientSecret,
} from '@openlup/platform/payments/contracts';
import { configurations } from '../owned/store.config.ts';
import { createAcquisitionFinancialPolicy } from '../owned/acquisition-policy.ts';
import { createQuoteShipping } from '../owned/quote-shipping.ts';
import { createOwnedPaymentRail, recipeCspToPaymentElementCsp } from '../owned/payment-rail.ts';
import { readHostPolicy } from '../host/content-policy.ts';
import { pricingPolicy } from '../host/quote-composition.ts';
import { pendingBindings } from '../host/bindings.ts';
import { buildContentSecurityPolicy, createApplication } from '../host/server.ts';
import type { StoreConfig } from '../shared/config.ts';

const FIXTURE_PAYMENT_CSP_MANIFEST = {
  schemaVersion: 1,
  providerKind: 'fixture_pay',
  notes: 'Offline fixture CSP manifest proving two-channel CSP delivery.',
  environments: {
    test: {
      'script-src': ['https://checkout-test.fixture-pay.example.test'],
      'style-src': ['https://checkout-test.fixture-pay.example.test'],
      'frame-src': ['https://checkout-test.fixture-pay.example.test'],
      'connect-src': [
        'https://checkout-test.fixture-pay.example.test',
        'https://analytics-test.fixture-pay.example.test',
      ],
      'img-src': ['https://checkout-test.fixture-pay.example.test'],
    },
    live: {
      'script-src': ['https://checkout-live.fixture-pay.example.test'],
      'style-src': ['https://checkout-live.fixture-pay.example.test'],
      'frame-src': ['https://checkout-live.fixture-pay.example.test'],
      'connect-src': ['https://checkout-live.fixture-pay.example.test'],
      'img-src': ['https://checkout-live.fixture-pay.example.test'],
    },
  },
} as const;

function createFixtureShippingAdapter(config: {
  readonly apiKey: string;
  readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  readonly supportedCurrencies: readonly string[];
}): CarrierRateQuotePort {
  const capabilities: CarrierRateCapabilities = Object.freeze({
    contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
    providerKind: 'fixture_ship',
    multiParcel: false,
    dimensionsRequired: false,
    supportedOriginCountries: Object.freeze(['US']),
    supportedDestinationCountries: Object.freeze(['US']),
    supportedCurrencies: Object.freeze(config.supportedCurrencies.map(c => c.toUpperCase())),
    deliveryKinds: Object.freeze(['courier'] as const),
    requiresCredentials: true,
  });

  return {
    capabilities,
    async quoteRates(request) {
      const refusal = validateCarrierRateRequestAgainstCapabilities(request, capabilities);
      if (refusal) return refusal;
      const auth = `Basic ${Buffer.from(`${config.apiKey}:`, 'utf8').toString('base64')}`;
      const response = await config.fetchImpl('https://api.fixture-ship.example.test/v2/shipments', {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify({ requestKey: request.requestKey }),
      });
      const payload = await response.json() as {
        readonly rates: readonly {
          readonly id: string;
          readonly carrier: string;
          readonly service: string;
          readonly amountMinor: number;
          readonly currency: string;
          readonly deliveryDays: number;
        }[];
      };
      if (payload.rates.length === 0) {
        return { kind: 'no_rates', providerKind: 'fixture_ship', diagnosticCode: 'fixture_no_rates' };
      }
      const rates = sortCarrierRateOptions(
        payload.rates.map(rate => ({
          carrierCode: rate.carrier.toLowerCase(),
          serviceCode: rate.id,
          serviceName: `${rate.carrier} ${rate.service}`,
          deliveryKind: 'courier' as const,
          amountMinor: rate.amountMinor,
          currency: rate.currency,
          transitEstimate: {
            kind: 'exact_days' as const,
            minDays: rate.deliveryDays,
            maxDays: rate.deliveryDays,
            guaranteed: false,
          },
        })),
      );
      return { kind: 'quoted', providerKind: 'fixture_ship', currency: request.currency, rates };
    },
  };
}

function computeCanonicalNotificationHmac(
  fields: {
    readonly pspReference: string;
    readonly originalReference: string;
    readonly merchantAccountCode: string;
    readonly merchantReference: string;
    readonly value: string;
    readonly currency: string;
    readonly eventCode: string;
    readonly success: string;
  },
  hmacKeyHex: string,
): string {
  const canonical = [
    fields.pspReference,
    fields.originalReference,
    fields.merchantAccountCode,
    fields.merchantReference,
    fields.value,
    fields.currency,
    fields.eventCode,
    fields.success,
  ].join(':');
  return createHmac('sha256', Buffer.from(hmacKeyHex, 'hex')).update(canonical, 'utf8').digest('base64');
}

function createFixturePaymentAdapter(config: {
  readonly apiKey: string;
  readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  readonly merchantAccount: string;
  readonly hmacKeysHex: readonly string[];
  readonly supportedCurrencies: readonly string[];
}): PaymentAdapter {
  const supportedCurrencies = config.supportedCurrencies.map(c => c.toUpperCase());
  const capabilities: PaymentAdapterCapabilities = {
    providerKind: 'fixture_pay',
    captureFlows: [{ kind: 'dropin_session', handoff: 'client-confirmed', methodFamilies: ['card'] }],
    requiresStoredMandateEvidence: false,
    unattendedChargeFlow: 'off_session_payment',
    payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
    methodHealth: { requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false },
    terminalOutcomeReporting: { kind: 'status_field', silenceBecomesSuspectAfterMinutes: 360 },
    mandateUpsertIsSubscriptionScoped: false,
    assessMandate: () => ({ chargeable: true }),
    supportedCurrencies,
    unattended: 'supported',
    readback: 'unsupported',
    close: 'unsupported',
    exactAbsence: 'unsupported',
    refundObservation: 'unsupported',
    refundCreate: 'unsupported',
    authorizationCaptureSplit: 'unsupported',
  };

  return {
    capabilities,
    attemptPort: {
      validateInput(input) {
        if (!supportedCurrencies.includes(input.money.currency.toUpperCase())) {
          throw new Error(`Unsupported currency: ${input.money.currency}`);
        }
      },
      async execute(input) {
        const response = await config.fetchImpl('https://checkout-test.fixture-pay.example.test/v1/sessions', {
          method: 'POST',
          headers: { 'x-api-key': config.apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({
            merchantAccount: config.merchantAccount,
            amount: { value: input.money.amountMinor, currency: input.money.currency },
            reference: input.intentRef,
          }),
        });
        const session = await response.json() as { readonly id: string; readonly sessionData: string };
        return {
          outcome: { kind: 'attempt', status: 'requires_action' },
          handoff: { kind: 'client-confirmed', payload: session.sessionData as TransientSecret },
          dispatch: { kind: 'dispatched', providerPaymentRef: session.id },
          diagnostics: { sessionId: session.id },
        };
      },
    },
    readbackPort: {
      async readPayment(input) {
        return { kind: 'unsupported', identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose };
      },
    },
    verifyPort: {
      async verifyAndNormalize(input) {
        const parsed = JSON.parse(new TextDecoder().decode(input.rawBody)) as {
          readonly notificationItems?: readonly {
            readonly NotificationRequestItem?: {
              readonly additionalData?: Readonly<Record<string, string>>;
              readonly amount?: { readonly value: number; readonly currency: string };
              readonly eventCode?: string;
              readonly eventDate?: string;
              readonly merchantAccountCode?: string;
              readonly merchantReference?: string;
              readonly pspReference?: string;
              readonly success?: string;
            };
          }[];
        };
        const item = parsed.notificationItems?.[0]?.NotificationRequestItem;
        if (!item?.additionalData?.hmacSignature || !item.amount || !item.pspReference || !item.merchantAccountCode || !item.merchantReference || !item.eventCode || !item.success) {
          return { kind: 'refusal', reason: 'malformed' };
        }
        const actualSig = Buffer.from(item.additionalData.hmacSignature, 'utf8');
        const matches = config.hmacKeysHex.some(keyHex => {
          const expected = Buffer.from(
            computeCanonicalNotificationHmac(
              {
                pspReference: item.pspReference!,
                originalReference: '',
                merchantAccountCode: item.merchantAccountCode!,
                merchantReference: item.merchantReference!,
                value: String(item.amount!.value),
                currency: item.amount!.currency,
                eventCode: item.eventCode!,
                success: item.success!,
              },
              keyHex,
            ),
            'utf8',
          );
          return actualSig.length === expected.length && timingSafeEqual(actualSig, expected);
        });
        if (!matches) {
          return { kind: 'refusal', reason: 'signature' };
        }
        return {
          kind: 'money',
          provider: 'fixture_pay',
          providerEventId: `${item.pspReference}:${item.eventCode}`,
          providerPaymentRef: item.pspReference,
          intentRef: item.additionalData['metadata.intentRef'] ?? item.merchantReference,
          attemptRef: item.additionalData['metadata.attemptRef'] ?? null,
          outcome: item.success === 'true' ? 'succeeded' : 'failed',
          money: { amountMinor: item.amount.value, currency: item.amount.currency },
          fingerprint: createHash('sha256').update(`fixture_pay:${item.pspReference}:${item.eventCode}`).digest('hex'),
          providerOccurredAt: item.eventDate ?? null,
        };
      },
    },
  };
}

function buildQuoteDeps(config: StoreConfig): Omit<QuoteShippingPromotionsDeps<AcquisitionQuoteRequest>, 'commerceSettingsPort'> {
  const promoDataPort: CommercePromoDataPort = {
    listActivePromotions: async () => [],
    countPaidOrders: async () => 0,
    countPaidOrdersByMode: async () => ({ oneTime: 0, subscription: 0 }),
    redemptionCounts: async () => new Map(),
    deviceFirstOrderRedeemed: async () => false,
  };
  const acquisition = {
    financialPolicy: createAcquisitionFinancialPolicy(),
    capability: (input: AcquisitionQuoteRequest) => input.acquisitionCapability,
  };
  const promotionCustomerSemantic = () => undefined;
  const promo = createQuotePromoDiscounts({ acquisition, promotionCustomerSemantic });
  const v2 = createQuotePromotionV2({
    ...promo,
    acquisition,
    promotionCustomerSemantic,
    minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor,
  });
  const automatic = createQuoteAutomaticPromotions<AcquisitionQuoteRequest>({
    ...promo,
    ...v2,
    acquisition,
    resolveEmailEligibility: () => true,
  });
  const codes = createQuotePromotionCodeAdjustments({
    minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor,
  });
  return { ...automatic, ...codes, promoDataPort };
}

test('two-channel CSP: fixture payment recipe CSP flows through owned/payment-rail.ts while owned/host-policy.json stays closed to script-src and frame-src', async () => {
  const fixtureTestCsp = recipeCspToPaymentElementCsp(FIXTURE_PAYMENT_CSP_MANIFEST, 'test');
  assert.deepEqual(fixtureTestCsp, {
    scriptSrc: ['https://checkout-test.fixture-pay.example.test'],
    styleSrc: ['https://checkout-test.fixture-pay.example.test'],
    frameSrc: ['https://checkout-test.fixture-pay.example.test'],
    connectSrc: [
      'https://checkout-test.fixture-pay.example.test',
      'https://analytics-test.fixture-pay.example.test',
    ],
    imgSrc: ['https://checkout-test.fixture-pay.example.test'],
  });

  const expectedHeader = buildContentSecurityPolicy(fixtureTestCsp);
  assert.match(expectedHeader, /script-src 'self' https:\/\/checkout-test\.fixture-pay\.example\.test/u);
  assert.match(expectedHeader, /style-src 'self' 'unsafe-inline' https:\/\/checkout-test\.fixture-pay\.example\.test/u);
  assert.match(expectedHeader, /frame-src https:\/\/checkout-test\.fixture-pay\.example\.test/u);
  assert.match(
    expectedHeader,
    /connect-src 'self' https:\/\/checkout-test\.fixture-pay\.example\.test https:\/\/analytics-test\.fixture-pay\.example\.test/u,
  );
  assert.match(expectedHeader, /img-src 'self' https:\/\/checkout-test\.fixture-pay\.example\.test/u);
  assert.match(expectedHeader, /frame-ancestors 'none'; base-uri 'none'; form-action 'self'$/u);

  const config = Object.values(configurations)[0]!;
  const server = createApplication(
    {
      ...pendingBindings(),
      paymentElement: {
        modulePath: '/assets/fixture-pay-dropin.js',
        csp: fixtureTestCsp,
      },
    },
    config,
    0,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/config`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-security-policy'), expectedHeader);
  } finally {
    server.close();
    server.closeIdleConnections();
  }

  // Channel 1 (`owned/host-policy.json`) remains strictly closed to script-src and frame-src.
  const tempRoot = await mkdtemp(join(tmpdir(), 'neutral-store-csp-channel-'));
  try {
    await mkdir(join(tempRoot, 'owned'), { recursive: true });
    for (const forbidden of ['script-src', 'frame-src']) {
      await writeFile(
        join(tempRoot, 'owned/host-policy.json'),
        JSON.stringify({ [forbidden]: ['https://checkout-test.fixture-pay.example.test'] }),
      );
      await assert.rejects(
        () => readHostPolicy(tempRoot),
        /starter_host_policy_invalid/u,
        `owned/host-policy.json must reject ${forbidden}`,
      );
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('offline E2E: mounted fixture shipping and payment adapters execute end-to-end through neutral-store owned seams', async () => {
  // 1. Mount fixture shipping adapter with injected offline fetchImpl (zero live network).
  const shippingCalls: Array<{ url: string; auth: string | null }> = [];
  const shippingAdapter = createFixtureShippingAdapter({
    apiKey: 'ship-offline-e2e-canary',
    fetchImpl: async (url, init) => {
      const headers = new Headers(init?.headers);
      shippingCalls.push({ url, auth: headers.get('authorization') });
      return new Response(
        JSON.stringify({
          id: 'shp_e2e_001',
          rates: [
            { id: 'rate_ground', carrier: 'CarrierA', service: 'Ground', amountMinor: 1140, currency: 'USD', deliveryDays: 4 },
            { id: 'rate_priority', carrier: 'CarrierB', service: 'Priority', amountMinor: 795, currency: 'USD', deliveryDays: 3 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    supportedCurrencies: ['USD'],
  });

  // Wire shipping adapter through the starter's existing owned/quote-shipping.ts seam.
  const baseConfig = Object.values(configurations)[0]!;
  const usConfig: StoreConfig = {
    ...baseConfig,
    market: { ...baseConfig.market, country: 'US', currency: 'USD' },
    offer: { ...baseConfig.offer, freeShippingFromMinor: 5000 },
  };
  const atTime = '2030-06-15T12:00:00.000Z';
  const deps = buildQuoteDeps(usConfig);
  const ownedShippingHook = createQuoteShipping<AcquisitionQuoteRequest>(
    usConfig,
    deps,
    async (input: QuoteShippingPromotionInput<AcquisitionQuoteRequest>) => {
      const quoted = await shippingAdapter.quoteRates({
        contractVersion: CARRIER_RATE_QUOTE_CONTRACT_VERSION,
        requestKey: 'e2e-quote-req-001',
        origin: { countryCode: 'US', postalCode: '94107', stateOrProvince: 'CA', city: 'San Francisco' },
        destination: { countryCode: 'US', postalCode: '10001', stateOrProvince: 'NY', city: 'New York', residential: true },
        parcels: [{ weightGrams: 500 }],
        currency: 'USD',
        atTime,
      });
      assert.equal(quoted.kind, 'quoted');
      const cheapestMinor = Math.min(...quoted.rates.map(r => r.amountMinor));
      return createQuoteShipping(
        { ...usConfig, offer: { ...usConfig.offer, shippingMinor: cheapestMinor } },
        deps,
      ).resolveQuoteShippingPromotions(input);
    },
  );

  const tax = { included: true as const, country: 'US', ...usConfig.purchase.tax };
  const quotePort = createDbBackedCommerceQuotePort({
    taxProfile: tax,
    supportedTaxProfiles: [tax],
    regionCode: 'US',
    currency: 'USD',
    now: () => atTime,
    isStrictD1Quote: false,
    hasPromotionCodePort: false,
    quoteCatalogReadPort: {
      listQuoteCatalogItems: async () => [{
        skuId: 'sku-e2e',
        skuCode: 'ITEM',
        variantId: 'variant-e2e',
        productSlug: 'item',
        netWeightG: 500,
        isAddon: false,
        sellability: { oneTime: true, subscription: true },
        documentRevision: { id: null, digest: null },
      }],
    },
    pricingResolverPort: {
      resolvePrice: async input => ({
        variantId: input.variantId,
        mode: input.mode,
        currency: 'USD',
        unitPriceMinor: 2500,
        priceEntryId: 'price-e2e',
        priceListId: 'list-e2e',
        amountKind: 'gross',
        resolvedAt: atTime,
        matchedMinQty: 1,
      }),
    },
    lineContext: () => ({}),
    quoteContext: (input: AcquisitionQuoteRequest) => () => ({
      mode: input.mode,
      cadenceDays: input.cadenceDays ?? null,
      promoCodes: input.promoCodes,
    }),
    ...deps,
    ...ownedShippingHook,
  });

  const snapshot = await quotePort.createServerAuthoritativeQuote(
    {
      mode: 'one_time',
      cadenceDays: null,
      lines: [{ sku: 'ITEM', quantity: 1 }],
      promoCodes: [],
      acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    },
    { pricingPolicy },
  );

  assert.equal(shippingCalls.length, 1);
  assert.equal(shippingCalls[0]!.url, 'https://api.fixture-ship.example.test/v2/shipments');
  assert.match(shippingCalls[0]!.auth ?? '', /^Basic /u);
  assert.equal(snapshot.quote.shippingGross?.amountMinor, 795);
  assert.equal(snapshot.quote.totalGross.amountMinor, 3295);
  assert.equal(snapshot.quote.context.shippingTerms?.flatMinor, 795);

  // 2. Mount fixture payment adapter through owned/payment-rail.ts with injected offline fetchImpl.
  const hmacKeyHex = '00112233'.repeat(8);
  const merchantAccount = 'OpenLupE2EMerchantTEST';
  const paymentCalls: Array<{ url: string; amountValue: number; amountCurrency: string }> = [];
  const paymentAdapter = createFixturePaymentAdapter({
    apiKey: 'pay-offline-e2e-canary',
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        amount: { value: number; currency: string };
        reference: string;
      };
      paymentCalls.push({ url, amountValue: parsed.amount.value, amountCurrency: parsed.amount.currency });
      return new Response(
        JSON.stringify({
          id: 'CS_E2E_SESSION_001',
          sessionData: 'e2e-session-data-marker',
          amount: parsed.amount,
          reference: parsed.reference,
          expiresAt: '2030-06-15T13:00:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
    merchantAccount,
    hmacKeysHex: [hmacKeyHex],
    supportedCurrencies: ['USD'],
  });

  const composedRail = createOwnedPaymentRail({
    adapters: [paymentAdapter],
    executor: {
      async query() {
        return { rows: [] };
      },
    },
    railMode: 'test',
    truth: usConfig.purchase.sandbox,
    resolveMethodOwner: async () => null,
    resolveSavedMethodOwner: async () => null,
  });

  assert.equal(composedRail.mode, 'provider');
  assert.equal(composedRail.registry?.get('fixture_pay'), paymentAdapter);
  assert.equal(composedRail.rails.get('fixture_pay')?.provider, 'fixture_pay');

  // Execute the payment attempt for the exact shipping-quoted total (3295 USD minor).
  const intentRef = 'intent-e2e-001';
  const attemptRef = 'attempt-e2e-001';
  const execution = await paymentAdapter.attemptPort.execute({
    attemptRef,
    intentRef,
    fingerprint: 'fp-e2e-001',
    providerIdempotencyKey: 'idem-e2e-001',
    money: { amountMinor: snapshot.quote.totalGross.amountMinor, currency: 'USD' },
    mode: 'test',
    purpose: 'initial',
    customerRef: 'shopper-e2e-001',
    methodSelection: { family: 'card' },
  });

  assert.equal(paymentCalls.length, 1);
  assert.equal(paymentCalls[0]!.url, 'https://checkout-test.fixture-pay.example.test/v1/sessions');
  assert.equal(paymentCalls[0]!.amountValue, 3295);
  assert.equal(paymentCalls[0]!.amountCurrency, 'USD');
  assert.equal(execution.outcome.kind, 'attempt');
  assert.equal(execution.outcome.status, 'requires_action');
  assert.equal(execution.dispatch.kind, 'dispatched');

  // Verify signed canonical HMAC-SHA256 webhook settles the exact shipping-quoted total.
  const pspReference = '8836000000009999';
  const hmacSignature = computeCanonicalNotificationHmac(
    {
      pspReference,
      originalReference: '',
      merchantAccountCode: merchantAccount,
      merchantReference: intentRef,
      value: '3295',
      currency: 'USD',
      eventCode: 'AUTHORISATION',
      success: 'true',
    },
    hmacKeyHex,
  );
  const webhookPayload = JSON.stringify({
    live: 'false',
    notificationItems: [{
      NotificationRequestItem: {
        additionalData: {
          hmacSignature,
          'metadata.intentRef': intentRef,
          'metadata.attemptRef': attemptRef,
        },
        amount: { value: 3295, currency: 'USD' },
        eventCode: 'AUTHORISATION',
        eventDate: atTime,
        merchantAccountCode: merchantAccount,
        merchantReference: intentRef,
        paymentMethod: 'visa',
        pspReference,
        success: 'true',
      },
    }],
  });

  const verified = await paymentAdapter.verifyPort.verifyAndNormalize({
    rawBody: new TextEncoder().encode(webhookPayload),
    headers: { 'content-type': 'application/json' },
    receivedAt: atTime,
  });
  assert.equal(verified.kind, 'money');
  assert.equal(verified.outcome, 'succeeded');
  assert.deepEqual(verified.money, { amountMinor: 3295, currency: 'USD' });
  assert.equal(verified.intentRef, intentRef);
  assert.equal(verified.attemptRef, attemptRef);

  const tampered = await paymentAdapter.verifyPort.verifyAndNormalize({
    rawBody: new TextEncoder().encode(webhookPayload.replace(hmacSignature, 'invalidBase64Signature==')),
    headers: { 'content-type': 'application/json' },
    receivedAt: atTime,
  });
  assert.deepEqual(tampered, { kind: 'refusal', reason: 'signature' });
});
