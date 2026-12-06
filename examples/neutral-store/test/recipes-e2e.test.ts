import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  type CarrierRateQuotePort,
} from '@openlup/platform/shipping';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { configurations } from '../owned/store.config.ts';
import { createAcquisitionFinancialPolicy } from '../owned/acquisition-policy.ts';
import { createQuoteShipping } from '../owned/quote-shipping.ts';
import { createOwnedPaymentRail, recipeCspToPaymentElementCsp } from '../owned/payment-rail.ts';
import { readHostPolicy } from '../host/content-policy.ts';
import { pricingPolicy } from '../host/quote-composition.ts';
import { pendingBindings } from '../host/bindings.ts';
import { buildContentSecurityPolicy, createApplication } from '../host/server.ts';
import type { StoreConfig } from '../shared/config.ts';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const recipesRoot = resolve(repoRoot, 'recipes');
const recipesRootUrl = pathToFileURL(recipesRoot).href;

// Provider recipes author NodeNext-style relative `.js` imports targeting sibling `.ts` sources.
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(recipesRootUrl)
      && specifier.startsWith('.')
      && specifier.endsWith('.js')
    ) {
      return next(`${specifier.slice(0, -3)}.ts`, context);
    }
    return next(specifier, context);
  },
});

interface EasyPostRecipeModule {
  createEasyPostHttpClient(config: {
    apiKey: string;
    fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  }): unknown;
  createEasyPostCarrierRateAdapter(config: {
    client: unknown;
    supportedCurrencies?: readonly string[];
  }): CarrierRateQuotePort;
}

interface AdyenRecipeModule {
  createAdyenHttpClient(config: {
    mode: 'test' | 'live';
    apiKey: string;
    fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  }): unknown;
  createAdyenPaymentAdapter(config: {
    client: unknown;
    merchantAccount: string;
    returnUrl: string;
    hmacKeysHex: readonly string[];
    mode: 'test' | 'live';
    supportedCurrencies: readonly string[];
    captureMode: 'immediate' | 'delayed';
  }): PaymentAdapter;
  computeAdyenNotificationHmac(
    fields: {
      pspReference: string;
      originalReference: string;
      merchantAccountCode: string;
      merchantReference: string;
      value: string;
      currency: string;
      eventCode: string;
      success: string;
    },
    hmacKeyHex: string,
  ): string;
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

test('two-channel CSP: Adyen recipe CSP flows through owned/payment-rail.ts while owned/host-policy.json stays closed to script-src and frame-src', async () => {
  const adyenCspRaw: unknown = JSON.parse(
    await readFile(resolve(recipesRoot, 'payments/adyen/browser/csp.json'), 'utf8'),
  );
  const adyenTestCsp = recipeCspToPaymentElementCsp(adyenCspRaw, 'test');
  assert.deepEqual(adyenTestCsp, {
    scriptSrc: ['https://checkoutshopper-test.adyen.com'],
    styleSrc: ['https://checkoutshopper-test.adyen.com'],
    frameSrc: ['https://checkoutshopper-test.adyen.com'],
    connectSrc: [
      'https://checkoutshopper-test.adyen.com',
      'https://checkoutanalytics-test.adyen.com',
    ],
    imgSrc: ['https://checkoutshopper-test.adyen.com'],
  });

  const expectedHeader = buildContentSecurityPolicy(adyenTestCsp);
  assert.match(expectedHeader, /script-src 'self' https:\/\/checkoutshopper-test\.adyen\.com/u);
  assert.match(expectedHeader, /style-src 'self' 'unsafe-inline' https:\/\/checkoutshopper-test\.adyen\.com/u);
  assert.match(expectedHeader, /frame-src https:\/\/checkoutshopper-test\.adyen\.com/u);
  assert.match(
    expectedHeader,
    /connect-src 'self' https:\/\/checkoutshopper-test\.adyen\.com https:\/\/checkoutanalytics-test\.adyen\.com/u,
  );
  assert.match(expectedHeader, /img-src 'self' https:\/\/checkoutshopper-test\.adyen\.com/u);
  assert.match(expectedHeader, /frame-ancestors 'none'; base-uri 'none'; form-action 'self'$/u);

  const config = Object.values(configurations)[0]!;
  const server = createApplication(
    {
      ...pendingBindings(),
      paymentElement: {
        modulePath: '/assets/adyen-dropin.js',
        csp: adyenTestCsp,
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
        JSON.stringify({ [forbidden]: ['https://checkoutshopper-test.adyen.com'] }),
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

test('offline E2E: mounted EasyPost shipping recipe and Adyen payment recipe execute end-to-end through neutral-store owned seams', async () => {
  const easypostModule = await import(
    pathToFileURL(resolve(recipesRoot, 'shipping/easypost/server/index.ts')).href
  ) as EasyPostRecipeModule;
  const adyenModule = await import(
    pathToFileURL(resolve(recipesRoot, 'payments/adyen/server/index.ts')).href
  ) as AdyenRecipeModule;

  // 1. Mount recipes/shipping/easypost with injected offline fetchImpl (zero live network).
  const easypostCalls: Array<{ url: string; auth: string | null }> = [];
  const easypostAdapter = easypostModule.createEasyPostCarrierRateAdapter({
    client: easypostModule.createEasyPostHttpClient({
      apiKey: 'ep-offline-e2e-canary',
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        easypostCalls.push({ url, auth: headers.get('authorization') });
        return new Response(
          JSON.stringify({
            id: 'shp_e2e_001',
            rates: [
              { id: 'rate_ups', carrier: 'UPS', service: 'Ground', rate: '11.40', currency: 'USD', delivery_days: 4 },
              { id: 'rate_usps', carrier: 'USPS', service: 'Priority', rate: '7.95', currency: 'USD', est_delivery_days: 3 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    }),
    supportedCurrencies: ['USD'],
  });

  // Wire EasyPost through the starter's existing owned/quote-shipping.ts seam.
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
      const quoted = await easypostAdapter.quoteRates({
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

  assert.equal(easypostCalls.length, 1);
  assert.equal(easypostCalls[0]!.url, 'https://api.easypost.com/v2/shipments');
  assert.match(easypostCalls[0]!.auth ?? '', /^Basic /u);
  assert.equal(snapshot.quote.shippingGross?.amountMinor, 795);
  assert.equal(snapshot.quote.totalGross.amountMinor, 3295);
  assert.equal(snapshot.quote.context.shippingTerms?.flatMinor, 795);

  // 2. Mount recipes/payments/adyen through owned/payment-rail.ts with injected offline fetchImpl.
  const hmacKeyHex = '00112233'.repeat(8);
  const merchantAccount = 'OpenLupE2EMerchantTEST';
  const adyenCalls: Array<{ url: string; amountValue: number; amountCurrency: string }> = [];
  const adyenAdapter = adyenModule.createAdyenPaymentAdapter({
    client: adyenModule.createAdyenHttpClient({
      mode: 'test',
      apiKey: 'adyen-offline-e2e-canary',
      fetchImpl: async (url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          amount: { value: number; currency: string };
          reference: string;
        };
        adyenCalls.push({ url, amountValue: parsed.amount.value, amountCurrency: parsed.amount.currency });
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
    }),
    merchantAccount,
    returnUrl: 'https://store.example.test/checkout/return',
    hmacKeysHex: [hmacKeyHex],
    mode: 'test',
    supportedCurrencies: ['USD'],
    captureMode: 'immediate',
  });

  const composedRail = createOwnedPaymentRail({
    adapters: [adyenAdapter],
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
  assert.equal(composedRail.registry?.get('adyen'), adyenAdapter);
  assert.equal(composedRail.rails.get('adyen')?.provider, 'adyen');

  // Execute the payment attempt for the exact EasyPost-quoted total (3295 USD minor).
  const intentRef = 'intent-e2e-001';
  const attemptRef = 'attempt-e2e-001';
  const execution = await adyenAdapter.attemptPort.execute({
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

  assert.equal(adyenCalls.length, 1);
  assert.equal(adyenCalls[0]!.url, 'https://checkout-test.adyen.com/v71/sessions');
  assert.equal(adyenCalls[0]!.amountValue, 3295);
  assert.equal(adyenCalls[0]!.amountCurrency, 'USD');
  assert.equal(execution.outcome.kind, 'attempt');
  assert.equal(execution.outcome.status, 'requires_action');
  assert.equal(execution.dispatch.kind, 'dispatched');

  // Verify signed Adyen AUTHORISATION webhook settles the exact EasyPost-quoted total.
  const pspReference = '8836000000009999';
  const hmacSignature = adyenModule.computeAdyenNotificationHmac(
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

  const verified = await adyenAdapter.verifyPort.verifyAndNormalize({
    rawBody: new TextEncoder().encode(webhookPayload),
    headers: { 'content-type': 'application/json' },
    receivedAt: atTime,
  });
  assert.equal(verified.kind, 'money');
  assert.equal(verified.outcome, 'succeeded');
  assert.deepEqual(verified.money, { amountMinor: 3295, currency: 'USD' });
  assert.equal(verified.intentRef, intentRef);
  assert.equal(verified.attemptRef, attemptRef);

  const tampered = await adyenAdapter.verifyPort.verifyAndNormalize({
    rawBody: new TextEncoder().encode(webhookPayload.replace(hmacSignature, 'invalidBase64Signature==')),
    headers: { 'content-type': 'application/json' },
    receivedAt: atTime,
  });
  assert.deepEqual(tampered, { kind: 'refusal', reason: 'signature' });
});
