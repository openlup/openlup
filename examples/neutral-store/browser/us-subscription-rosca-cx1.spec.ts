import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { brandTransientSecret } from '@openlup/platform/payments';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { createApplication } from '../host/server.ts';
import { bindOfflineCardElement, offlineCardModule } from './card-payment-element.ts';
import { composeNativeBindings } from '../host/native-composition.ts';
import { createOriginPolicy } from '../host/origin-policy.ts';
import { createUsTaxLifecycleBridge } from '../host/us-exclusive-tax.ts';
import { listSubscriptionTermsAcceptances } from '../host/acquisition-predecessors.ts';
import { createPrivateCapture } from '../host/private-capture.ts';
import { runScheduledCare } from '../host/scheduled-renewal.ts';
import { readStarterCatalogueRules } from '../host/editor-catalogue.ts';
import { applyDemoSeed, demonstrationMarker } from '../installation/install.ts';
import { configurations } from '../owned/store.config.ts';
import { subscriptionEditing } from '../owned/subscription-editing.ts';
import { set } from '../shared/policy.ts';
import { routes } from '../shared/routes.ts';
import type { StoreConfig } from '../shared/config.ts';
import { fillBuyer } from './buyer.ts';

const PROVIDER_KIND = 'card_gateway';
const WEBHOOK_SECRET = 'whsec_e2e_rosca_subscription_secret';
const primaryConfig = Object.values(configurations)[0]!;
const primarySku = `US-${primaryConfig.offer.products[0]!.sku}`;
const primaryLocale = primaryConfig.market.defaultLocale;

interface CareBrowserFixture {
  id: string;
  baseURL: string;
  ownerUrl: string;
  runtimeUrl: string;
  state: string;
}

function buildUsGovernedSubscriptionStoreConfig(): StoreConfig {
  const base = structuredClone(primaryConfig);
  const usId = `${base.id}-us`;
  const governedDays = set(28, 30, 56, 60);
  const usProducts = base.offer.products.map(product => ({
    ...product,
    sku: `US-${product.sku}`,
    unitPrice: { amountMinor: product.unitPrice.amountMinor, currency: 'USD' },
  }));
  const classicBySku = Object.fromEntries(
    Object.entries(base.subscriptionOffers.classic.bySku).map(([sku, rules]) => [
      `US-${sku}`,
      [{ days: governedDays, quantities: rules[0]!.quantities }],
    ]),
  );
  const sizedBySku = Object.fromEntries(
    Object.entries(base.subscriptionOffers.sized.bySku).map(([sku, rules]) => [
      `US-${sku}`,
      [{ days: governedDays, quantities: rules[0]!.quantities }],
    ]),
  );
  const usSubscriptionOffers = {
    classic: {
      ...base.subscriptionOffers.classic,
      days: governedDays,
      checkoutDays: governedDays,
      preferredDays: governedDays,
      defaultDays: 30,
      bySku: classicBySku,
    },
    sized: {
      ...base.subscriptionOffers.sized,
      days: governedDays,
      checkoutDays: governedDays,
      preferredDays: governedDays,
      defaultDays: 30,
      bySku: sizedBySku,
    },
  };
  const usStockQuantities = Object.fromEntries(
    Object.entries(base.purchase.stock.quantities).map(([sku, qty]) => [`US-${sku}`, qty]),
  );
  return {
    ...base,
    id: usId,
    market: { ...base.market, country: 'US', currency: 'USD', timezone: 'America/New_York' },
    offer: {
      ...base.offer,
      shippingMinor: 500,
      freeShippingFromMinor: 10_000,
      cadenceDays: [28, 30, 56, 60],
      defaultCadenceDays: 30,
      products: usProducts,
    },
    subscriptionOffers: usSubscriptionOffers,
    subscriptionEditing: subscriptionEditing(usProducts, usSubscriptionOffers),
    quote: {
      ...base.quote,
      acquisition: {
        ...base.quote.acquisition,
        enabled: false,
        graduationCadenceDays: 30,
      },
    },
    renewal: {
      ...base.renewal,
      notices: {
        ...base.renewal.notices,
        locale: primaryLocale,
        countryLocales: { US: primaryLocale },
      },
      subscriptionCare: {
        ...base.renewal.subscriptionCare,
        retention: {
          ...base.renewal.subscriptionCare.retention,
          offerPresentation: 'off',
        },
      },
    },
    purchase: {
      ...base.purchase,
      stock: { ...base.purchase.stock, quantities: usStockQuantities },
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'US destination sales tax' },
      taxBasis: 'tax_exclusive',
      taxExclusive: {
        installationRef: `starter-demo:${base.id}-us`,
        accountRef: 'acct_test_us_sub_e2e',
        mode: 'test',
        channelKey: PROVIDER_KIND,
        providerKey: PROVIDER_KIND,
        paymentAccountRef: 'acct_test_us_sub_e2e',
        market: 'US',
        shipFromRef: 'origin-us-ny',
        policyRevision: 'us-policy-v1',
        classMapRevision: 'us-class-map-v1',
        defaultTaxClassKey: 'standard',
        shippingTaxClassKey: 'shipping',
        carrierRef: 'carrier-us',
        serviceRef: 'ground',
        registeredSubdivisions: ['NY', 'CA'],
        origin: {
          line1: '100 Warehouse Way',
          city: 'Albany',
          postalCode: '12207',
          countryCode: 'US',
          subdivisionCode: 'NY',
        },
      },
    },
  };
}

function createSignedWebhookHeaders(rawBody: string, secret = WEBHOOK_SECRET, stampSec = Math.floor(Date.now() / 1000)) {
  const digest = createHmac('sha256', secret).update(`${stampSec}.${rawBody}`).digest('hex');
  return { 'x-card-gateway-signature': `t=${stampSec},v1=${digest}` };
}

function createOfflineSubscriptionCardGatewayAdapter(secret: string) {
  let seq = 0;
  const createdIntents: Array<{
    providerPaymentRef: string;
    clientSecret: string | null;
    intentRef: string;
    amountMinor: number;
    currency: string;
    orderMode: string | undefined;
    saveForFutureUse: boolean;
    setupFutureUsage: 'off_session' | undefined;
    paymentMethodTypes: readonly string[];
    captureMethod: 'automatic';
    customerRef: string;
  }> = [];

  const adapter: PaymentAdapter = {
    capabilities: {
      providerKind: PROVIDER_KIND,
      captureFlows: [{ kind: 'card_payment', handoff: 'client-confirmed', methodFamilies: ['card'] }],
      requiresStoredMandateEvidence: false,
      assessMandate: () => ({ chargeable: true }),
      unattendedChargeFlow: 'off_session_payment',
      payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
      methodHealth: { requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false },
      terminalOutcomeReporting: { kind: 'status_field', silenceBecomesSuspectAfterMinutes: 360 },
      mandateUpsertIsSubscriptionScoped: false,
      supportedCurrencies: ['USD'],
      unattended: 'supported',
      readback: 'unsupported',
      close: 'unsupported',
      exactAbsence: 'unsupported',
      refundObservation: 'supported',
      refundCreate: 'unsupported',
      authorizationCaptureSplit: 'unsupported',
    },
    attemptPort: {
      validateInput(input) {
        if (input.money.currency !== 'USD' || input.money.amountMinor <= 0) {
          throw new Error('Unsupported payment input');
        }
        if (input.purpose === 'renewal-unattended' && !input.storedMethod?.reference) {
          throw new Error('Stored method reference required for off-session renewal');
        }
      },
      async execute(input) {
        seq += 1;
        const providerPaymentRef = `pi_sub_e2e_${seq}_${randomUUID().slice(0, 8)}`;
        const isRenewal = input.purpose === 'renewal-unattended';
        const clientSecret = isRenewal ? null : `${providerPaymentRef}_secret_${randomBytes(12).toString('hex')}`;
        const customerRef = input.customerRef ?? `cus_e2e_${(input.clientId ?? randomUUID()).slice(0, 8)}`;
        const setupFutureUsage = input.saveForFutureUse ? 'off_session' : undefined;
        createdIntents.push({
          providerPaymentRef,
          clientSecret,
          intentRef: input.intentRef,
          amountMinor: input.money.amountMinor,
          currency: input.money.currency,
          orderMode: input.orderMode,
          saveForFutureUse: input.saveForFutureUse === true,
          setupFutureUsage,
          paymentMethodTypes: ['card'],
          captureMethod: 'automatic',
          customerRef,
        });
        return {
          outcome: { kind: 'attempt', status: 'sent_to_provider' },
          dispatch: { kind: 'dispatched', providerPaymentRef },
          ...(clientSecret ? { handoff: { kind: 'client-confirmed' as const, payload: brandTransientSecret(clientSecret) } } : {}),
          diagnostics: { webhookExpected: true, recoveryRequired: false },
          persistence: {
            providerSessionId: providerPaymentRef,
            nextActionKind: isRenewal ? null : 'sca_required',
            customerProviderRef: customerRef,
            requestPayload: {
              paymentMethodTypes: ['card'],
              captureMethod: 'automatic',
              ...(setupFutureUsage ? { setupFutureUsage } : {}),
              ...(isRenewal ? { offSession: true, confirm: true } : {}),
              amountMinor: input.money.amountMinor,
              currency: input.money.currency,
            },
            responsePayload: {
              providerStatus: isRenewal ? 'processing' : 'requires_payment_method',
              providerAttemptId: providerPaymentRef,
              providerSessionIdPresent: true,
              customerRefPresent: true,
            },
          },
        };
      },
    },
    verifyPort: {
      async verifyAndNormalize(input) {
        const header = Object.entries(input.headers).find(([key]) => key.toLowerCase() === 'x-card-gateway-signature')?.[1];
        if (typeof header !== 'string') return { kind: 'refusal', reason: 'signature' };
        const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header.trim());
        if (!match) return { kind: 'refusal', reason: 'signature' };
        const stamp = Number(match[1]);
        if (Math.abs(Math.floor(Date.now() / 1000) - stamp) > 300) return { kind: 'refusal', reason: 'stale' };
        const rawText = Buffer.from(input.rawBody).toString('utf8');
        const expected = createHmac('sha256', secret).update(`${stamp}.${rawText}`).digest('hex');
        const left = Buffer.from(match[2]!, 'utf8');
        const right = Buffer.from(expected, 'utf8');
        if (left.length !== right.length || !timingSafeEqual(left, right)) {
          return { kind: 'refusal', reason: 'signature' };
        }
        const parsed = JSON.parse(rawText) as {
          id: string;
          type: 'payment.succeeded';
          createdAt: string;
          providerPaymentRef: string;
          intentRef: string;
          amountMinor: number;
          currency: string;
          customerRef?: string;
          paymentMethodRef?: string;
          setupFutureUsage?: 'off_session';
        };
        const money = { amountMinor: parsed.amountMinor, currency: parsed.currency };
        const reusableMethod = parsed.setupFutureUsage === 'off_session' && parsed.paymentMethodRef && parsed.customerRef
          ? {
            providerCustomerRef: parsed.customerRef,
            providerMethodRef: parsed.paymentMethodRef,
            providerMandateRef: `mandate_${parsed.paymentMethodRef}`,
            methodKind: 'card',
            status: 'active' as const,
            consentSnapshot: {
              setupFutureUsage: 'off_session',
              cardExpMonth: 12,
              cardExpYear: 2030,
            },
          }
          : undefined;
        const base = {
          provider: PROVIDER_KIND,
          providerEventId: parsed.id,
          providerOccurredAt: parsed.createdAt,
          kind: 'money' as const,
          providerPaymentRef: parsed.providerPaymentRef,
          intentRef: parsed.intentRef,
          attemptRef: null,
          outcome: 'succeeded' as const,
          money,
          ...(reusableMethod ? { reusableMethod } : {}),
        };
        const fingerprint = createHash('sha256').update(JSON.stringify(base)).digest('hex');
        return {
          ...base,
          fingerprint,
          capturedAmountBasis: 'provider_capture_v1' as const,
          providerAuditPayload: {
            provider: PROVIDER_KIND,
            eventId: parsed.id,
            eventType: parsed.type,
            providerPaymentId: parsed.providerPaymentRef,
            amountMinor: parsed.amountMinor,
            currency: parsed.currency,
          },
        };
      },
    },
    readbackPort: {
      async readPayment(input) {
        return { identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose, kind: 'unsupported' };
      },
    },
  };

  return { adapter, createdIntents };
}

async function loopbackPort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(done => probe.close(() => done()));
  return port;
}

async function readCapturedNotices(dir: string) {
  const entries = (await readdir(dir)).filter(name => name.endsWith('.json'));
  const records: Array<Record<string, unknown>> = [];
  for (const name of entries) {
    const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as { record?: unknown };
    if (parsed.record && typeof parsed.record === 'object' && !Array.isArray(parsed.record)) {
      records.push(parsed.record as Record<string, unknown>);
    }
  }
  return records;
}

test.use({ storageState: { cookies: [], origins: [] } });

test('US governed subscription M3-A E2E: ROSCA/ARL UI order, O-19/D07 guard, off_session card checkout, pricingMode=net_fixed, acceptance audit, reprice lock, and 1-click CX-1 cancel + emails', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== primaryConfig.id, 'Run the US ROSCA/ARL governed subscription E2E once against a disposable database on the provisioned PostgreSQL cluster');
  test.setTimeout(120_000);

  const usConfig = buildUsGovernedSubscriptionStoreConfig();
  const entries = JSON.parse(readFileSync('.context/care-browser/fixtures.json', 'utf8')) as CareBrowserFixture[];
  const selected = entries.find(row => row.id === info.project.name && row.baseURL === baseURL) ?? entries.find(row => row.id === info.project.name);
  assert.ok(selected && selected.ownerUrl && selected.runtimeUrl, 'care-browser fixtures.json must provide ownerUrl and runtimeUrl');

  const database = `us_rosca_m3a_${randomUUID().replaceAll('-', '')}`;
  const ownerUrlObj = new URL(selected.ownerUrl);
  ownerUrlObj.pathname = `/${database}`;
  const ownerUrl = ownerUrlObj.href;
  const runtimeUrlObj = new URL(selected.runtimeUrl);
  runtimeUrlObj.pathname = `/${database}`;
  const runtimeUrl = runtimeUrlObj.href;

  let adminClient: pg.Client | undefined;
  let databaseCreated = false;
  let ownerPool: pg.Pool | undefined;
  let stateDir: string | undefined;
  let bindings: Awaited<ReturnType<typeof composeNativeBindings>> | undefined;
  let server: ReturnType<typeof createApplication> | undefined;

  try {
    adminClient = new pg.Client({ connectionString: selected.ownerUrl });
    await adminClient.connect();
    const { rows: [target] } = await adminClient.query<{ marker: string | null }>(
      "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()",
    );
    assert.equal(target?.marker, demonstrationMarker);
    await adminClient.query(`CREATE DATABASE ${database} TEMPLATE catalogue_browser_template`);
    databaseCreated = true;
    await adminClient.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`);

    ownerPool = new pg.Pool({ connectionString: ownerUrl });

    stateDir = await mkdtemp(join(selected.state, 'us-m3a-'));
    const mailboxDir = join(stateDir, 'mailbox');
    const captureDir = join(stateDir, 'captured-messages');
    const catalogueRules = readStarterCatalogueRules();
    await applyDemoSeed(usConfig, {
      connection: ownerPool,
      installRole: decodeURIComponent(ownerUrlObj.username),
      runtimeRole: decodeURIComponent(runtimeUrlObj.username),
      catalogueBuildDirectory: join(stateDir, 'catalogue-builds'),
      ...(catalogueRules ? { catalogueRules } : {}),
      close: async () => {},
    });

    const pubPass = readFileSync(join(selected.state, 'publication-password'), 'utf8').trim();
    const keyring = { current: randomBytes(32).toString('base64url') };
    await writeFile(join(stateDir, 'quote-key.json'), JSON.stringify(keyring), { mode: 0o600 });

    const port = await loopbackPort();
    const usBaseUrl = `http://127.0.0.1:${port}`;
    const originPolicy = createOriginPolicy(usConfig, port);
    usConfig.publicOrigin = usBaseUrl;

    const taxLifecycle = createUsTaxLifecycleBridge({ config: usConfig });
    const { adapter: paymentAdapter, createdIntents } = createOfflineSubscriptionCardGatewayAdapter(WEBHOOK_SECRET);

    bindings = await composeNativeBindings(runtimeUrl, originPolicy, usConfig, keyring, pubPass, {
      captureDirectory: captureDir,
      taxLifecycle,
      paymentAdapter,
      paymentRailMode: 'test',
      paymentElement: { modulePath: offlineCardModule },
    });
    server = createApplication(bindings, usConfig, port);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');

    const postAction = async (operation: string, data: Record<string, unknown>, key = randomUUID()) => {
      const response = await page.request.post(`${usBaseUrl}/api/actions/${operation}`, {
        headers: { Origin: usBaseUrl, 'X-Starter-Request': '1', 'Idempotency-Key': key },
        data,
      });
      return { status: response.status(), body: await response.json() as { ok: boolean; code?: string; value?: Record<string, unknown> } };
    };

    // --- 0. Verify O-19/D07 server-side refusals (invalid cadence + missing/oversized disclosure) ---
    const invalidCadenceQuote = await postAction('offer.validate', {
      locale: primaryLocale,
      configuration: usConfig.id,
      country: 'US',
      subdivisionCode: 'CA',
      termsRevision: usConfig.legal.revision,
      acquisitionCapability: 'subscription-acquisition.v1',
      cart: { schemaVersion: 1, configuration: usConfig.id, mode: 'subscription', cadenceDays: 14, lines: [{ sku: primarySku, quantity: 1 }] },
    });
    assert.equal(invalidCadenceQuote.body.ok, false);
    assert.equal(invalidCadenceQuote.body.code, 'subscription_cadence_not_permitted');

    const missingDisclosureCreate = await postAction('checkout.create', {
      locale: primaryLocale,
      configuration: usConfig.id,
      country: 'US',
      subdivisionCode: 'CA',
      termsRevision: usConfig.legal.revision,
      termsAccepted: true,
      acquisitionCapability: 'subscription-acquisition.v1',
      email: 'missing-disclosure@example.test',
      firstName: 'Alex',
      lastName: 'Buyer',
      phone: '+14155550100',
      line1: '100 Market St',
      city: 'San Francisco',
      postalCode: '94105',
      expectedTotal: { amountMinor: 1000, currency: 'USD' },
      cart: { schemaVersion: 1, configuration: usConfig.id, mode: 'subscription', cadenceDays: 30, lines: [{ sku: primarySku, quantity: 1 }] },
    });
    assert.equal(missingDisclosureCreate.body.ok, false);
    assert.equal(missingDisclosureCreate.body.code, 'subscription_disclosure_required');

    const oversizedDisclosureCreate = await postAction('checkout.create', {
      locale: primaryLocale,
      configuration: usConfig.id,
      country: 'US',
      subdivisionCode: 'CA',
      termsRevision: usConfig.legal.revision,
      termsAccepted: true,
      disclosureVersion: 'rosca-arl-v1:test',
      renderedDisclosure: 'x'.repeat(65_537),
      acquisitionCapability: 'subscription-acquisition.v1',
      email: 'oversized-disclosure@example.test',
      firstName: 'Alex',
      lastName: 'Buyer',
      phone: '+14155550100',
      line1: '100 Market St',
      city: 'San Francisco',
      postalCode: '94105',
      expectedTotal: { amountMinor: 1000, currency: 'USD' },
      cart: { schemaVersion: 1, configuration: usConfig.id, mode: 'subscription', cadenceDays: 30, lines: [{ sku: primarySku, quantity: 1 }] },
    });
    assert.equal(oversizedDisclosureCreate.body.ok, false);
    assert.equal(oversizedDisclosureCreate.body.code, 'subscription_disclosure_too_large');

    // --- 1. Inject offline card-only Payment Element harness & build governed US subscription (cadence 30d) ---
    const cardModuleRequests = await bindOfflineCardElement(page);

    const buyerEmail = `us-sub-rosca-${randomUUID().slice(0, 8)}@example.test`;
    await page.goto(`${usBaseUrl}${routes.builder[primaryLocale]}`);
    await page.getByRole('spinbutton').first().fill('1');
    await page.locator('select[name="mode"]').selectOption('subscription');
    await page.locator('select[name="cadenceDays"]').selectOption('30');
    await page.locator('form.builder button[type="submit"]').click();
    await page.goto(`${usBaseUrl}${routes.checkout[primaryLocale]}`);

    const emailInput = page.locator('input[name="email"]');
    const subdivisionInput = page.locator('input[name="subdivisionCode"]');
    await expect(subdivisionInput).toBeVisible();
    await fillBuyer(page);
    const quoteRespPromise = page.waitForResponse(res => res.url().endsWith('/api/actions/offer.validate'));
    await emailInput.fill(buyerEmail);
    await subdivisionInput.fill('CA');
    await subdivisionInput.press('Tab');
    await quoteRespPromise;

    // --- Assert ROSCA / CA ARL inline disclosure & strict DOM order BEFORE Payment Element mount/entry ---
    const disclosureLocator = page.locator('[data-rosca-disclosure]');
    const consentCheckbox = page.locator('input[name="termsAccepted"]');
    const paymentHost = page.locator('[data-payment-element-host]');
    const placeOrderBtn = page.locator('button[data-openlup-action="place_order"]');

    await expect(disclosureLocator).toBeVisible();
    const renderedDisclosureText = (await page.locator('[data-rosca-disclosure-text]').textContent()) ?? '';
    const disclosureVersionAttr = await disclosureLocator.getAttribute('data-disclosure-version');
    const disclosureBytesAttr = Number(await disclosureLocator.getAttribute('data-disclosure-bytes'));
    assert.ok(renderedDisclosureText.length > 0, 'inline ROSCA disclosure must render');
    assert.match(renderedDisclosureText, /30/);
    assert.match(renderedDisclosureText, /sales tax|podatek/i);
    assert.match(renderedDisclosureText, new RegExp(`${routes.account[primaryLocale].replace('/', '\\/')}#subscriptions`));
    assert.ok(disclosureBytesAttr >= 1 && disclosureBytesAttr <= 65_536);
    assert.equal(Buffer.byteLength(renderedDisclosureText, 'utf8'), disclosureBytesAttr);

    // Strict DOM document order: disclosure -> consent checkbox -> Payment Element host
    const domOrderOk = await page.evaluate(() => {
      const disclosure = document.querySelector('[data-rosca-disclosure]');
      const consent = document.querySelector('input[name="termsAccepted"]');
      const host = document.querySelector('[data-payment-element-host]');
      if (!disclosure || !consent || !host) return false;
      const disclosureBeforeConsent = Boolean(disclosure.compareDocumentPosition(consent) & Node.DOCUMENT_POSITION_FOLLOWING);
      const consentBeforeHost = Boolean(consent.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING);
      return disclosureBeforeConsent && consentBeforeHost;
    });
    assert.equal(domOrderOk, true, 'ROSCA disclosure -> consent checkbox -> Payment Element host must be in strict DOM order');

    // Consent MUST be unchecked by default; Payment Element MUST NOT be mounted and submit MUST be blocked!
    await expect(consentCheckbox).not.toBeChecked();
    await expect(placeOrderBtn).toBeDisabled();
    await expect(paymentHost).toBeHidden();
    await expect(page.locator('[data-stub-card-element="mounted"]')).toHaveCount(0);
    assert.equal(cardModuleRequests(), 0);

    // Checking then unchecking consent re-disables submission and keeps Payment Element unmounted.
    await consentCheckbox.check();
    await expect(placeOrderBtn).toBeEnabled();
    await consentCheckbox.uncheck();
    await expect(placeOrderBtn).toBeDisabled();
    await expect(paymentHost).toBeHidden();

    // --- 2. Check consent -> submit -> off_session PaymentIntent -> card-only Payment Element -> signed webhook ---
    await consentCheckbox.check();
    await expect(placeOrderBtn).toBeEnabled();

    const createPromise = page.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
    await placeOrderBtn.click();
    const createResp = await createPromise;
    const createBody = await createResp.json() as {
      ok: boolean;
      value?: { orderRef: string; total?: { amountMinor: number; currency: string }; paymentHandoff?: { kind: string; clientSecret: string } };
    };
    assert.equal(createBody.ok, true, JSON.stringify(createBody));
    const orderId = createBody.value!.orderRef;
    const payableMinor = createBody.value!.total!.amountMinor;
    assert.ok(createBody.value!.paymentHandoff?.clientSecret.includes('_secret_'));

    // PaymentIntent must have setup_future_usage='off_session', payment_method_types=['card'], capture_method='automatic'.
    assert.equal(createdIntents.length, 1);
    const createdIntent = createdIntents[0]!;
    assert.equal(createdIntent.orderMode, 'subscription_cycle');
    assert.equal(createdIntent.saveForFutureUse, true);
    assert.equal(createdIntent.setupFutureUsage, 'off_session');
    assert.deepEqual(createdIntent.paymentMethodTypes, ['card']);
    assert.equal(createdIntent.captureMethod, 'automatic');
    assert.equal(createdIntent.amountMinor, payableMinor);

    // Card-only Payment Element mounts now inside [data-payment-element-host].
    await expect(paymentHost).toBeVisible();
    await expect(page.locator('[data-stub-card-element="mounted"]')).toBeVisible();
    const cardOptions = await page.locator('[data-stub-card-element="mounted"]').getAttribute('data-card-options');
    assert.deepEqual(JSON.parse(cardOptions ?? 'null'), {
      paymentMethodOrder: ['card'],
      wallets: { applePay: 'never', googlePay: 'never' },
    });

    // Confirm card in browser -> awaiting_authority (never claims paid before webhook).
    await page.locator('[data-payment-element-confirm]').click();
    await expect(page.locator('[data-openlup-state="awaiting_authority"]')).toBeVisible();

    // Deliver signed webhook -> settles order, saves reusable card method, activates governed subscription, records acceptance!
    const occurredAt = new Date().toISOString();
    const webhookPayload = JSON.stringify({
      id: `evt_sub_paid_${randomUUID().slice(0, 8)}`,
      type: 'payment.succeeded',
      createdAt: occurredAt,
      providerPaymentRef: createdIntent.providerPaymentRef,
      intentRef: createdIntent.intentRef,
      amountMinor: payableMinor,
      currency: 'USD',
      customerRef: createdIntent.customerRef,
      paymentMethodRef: `pm_e2e_card_${randomUUID().slice(0, 8)}`,
      setupFutureUsage: 'off_session',
    });
    const webhookResp1 = await page.request.post(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      headers: { 'content-type': 'application/json', ...createSignedWebhookHeaders(webhookPayload) },
      data: webhookPayload,
    });
    assert.equal(webhookResp1.status(), 200, await webhookResp1.text());

    // Duplicate signed webhook replay must be 100% idempotent.
    const webhookResp2 = await page.request.post(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      headers: { 'content-type': 'application/json', ...createSignedWebhookHeaders(webhookPayload) },
      data: webhookPayload,
    });
    assert.equal(webhookResp2.status(), 200, await webhookResp2.text());

    // Browser transitions to paid via checkout.read.
    await expect(page.locator('[data-openlup-state="paid"]')).toBeVisible({ timeout: 15_000 });

    // Verify PostgreSQL state: active subscription, pricingMode='net_fixed', renewal terms, and subscription_terms_acceptances!
    const { rows: [subRow] } = await ownerPool.query<{
      id: string;
      client_id: string;
      status: string;
      cadence_days: number;
      settlement_channel_key: string;
      pricing_mode: string;
      agreed_unit_minor: string;
    }>(
      `SELECT s.id, s.client_id, s.status, s.cadence_days,
              t.settlement_channel_key,
              public.subscription_renewal_purchase_terms(s.id)#>>'{renewalTerms,pricingMode}' AS pricing_mode,
              l.unit_amount_minor AS agreed_unit_minor
       FROM public.subscriptions s
       JOIN public.subscription_renewal_terms t ON t.subscription_id = s.id
       JOIN public.subscription_renewal_term_lines l ON l.subscription_id = s.id
       JOIN public.clients c ON c.id = s.client_id
       WHERE lower(c.email) = lower($1)
       LIMIT 1`,
      [buyerEmail],
    );
    assert.ok(subRow, 'expected activated governed subscription in PostgreSQL');
    assert.equal(subRow.status, 'active');
    assert.equal(subRow.cadence_days, 30);
    assert.equal(subRow.settlement_channel_key, PROVIDER_KIND);
    assert.equal(subRow.pricing_mode, 'net_fixed');
    const agreedP1Minor = Number(subRow.agreed_unit_minor);
    assert.ok(agreedP1Minor > 0);

    // Verify append-only subscription_terms_acceptances row via R1b RPC!
    const acceptances = await listSubscriptionTermsAcceptances(ownerPool, {
      clientId: subRow.client_id,
      orderId,
      subscriptionId: subRow.id,
    });
    assert.equal(acceptances.length, 1);
    assert.equal(acceptances[0]!.pricingMode, 'net_fixed');
    assert.equal(acceptances[0]!.disclosureVersion, disclosureVersionAttr);
    assert.equal(acceptances[0]!.renderedDisclosure, renderedDisclosureText);

    // Run scheduled care to write enrollment confirmation email to starter mailbox.
    const mailboxCapture = createPrivateCapture(mailboxDir);
    const careAfterEnroll = await runScheduledCare(runtimeUrl, usConfig, { publicOrigin: usBaseUrl, capture: mailboxCapture });
    const noticesAfterEnroll = await readCapturedNotices(mailboxDir);
    const createdEmail = noticesAfterEnroll.find(
      row => row.kind === 'subscription.created' && row.subscriptionId === subRow.id,
    );
    assert.ok(createdEmail, `expected subscription.created email; care=${JSON.stringify(careAfterEnroll)} notices=${JSON.stringify(noticesAfterEnroll)}`);
    assert.equal(createdEmail.subject, { pl: 'Potwierdzenie subskrypcji', en: 'Subscription enrollment confirmation' }[primaryLocale]);
    assert.match(String(createdEmail.body), /30/);
    assert.match(String(createdEmail.body), {
      pl: /^Następna płatność: .+ plus podatek, planowana na .+\. Termin może się przesunąć na później, gdy dotrze przesyłka\.$/m,
      en: /^Next charge: .+ plus tax, planned for .+\. The date can move later when a parcel arrives\.$/m,
    }[primaryLocale]);
    assert.ok(String(createdEmail.body).split('\n').includes({
      pl: 'Należny podatek jest obliczany przy każdym odnowieniu.',
      en: 'Applicable sales tax is calculated at each renewal.',
    }[primaryLocale]), String(createdEmail.body));
    assert.doesNotMatch(String(createdEmail.body), /net_fixed/);
    assert.match(String(createdEmail.body), new RegExp(`${routes.account[primaryLocale].replace('/', '\\/')}\\?sub=${subRow.id}#subscriptions`));

    // --- 3. Admin reprices SKU from P1 to P2 -> existing active subscription stays locked at P1! ---
    const { rows: [skuInfo] } = await ownerPool.query<{
      sku_id: string;
      price_list_id: string;
      price_entry_id: string;
      base_unit_minor: string;
    }>(
      `SELECT sku.id AS sku_id, pl.id AS price_list_id, pe.id AS price_entry_id, pe.unit_price_minor AS base_unit_minor
       FROM public.catalog_skus sku
       JOIN public.price_entries pe ON pe.variant_id = sku.id AND pe.active AND pe.mode = 'one_time' AND pe.min_qty = 1
       JOIN public.price_lists pl ON pl.id = pe.price_list_id AND pl.amount_basis = 'tax_exclusive'
       WHERE sku.sku = $1 LIMIT 1`,
      [primarySku],
    );
    assert.ok(skuInfo);
    const oldBaseMinor = Number(skuInfo.base_unit_minor);
    const newBaseMinor = oldBaseMinor + 500;
    const repriceClient = await ownerPool.connect();
    try {
      await repriceClient.query('BEGIN');
      // Both rows change at one already-effective instant. The app clock can
      // trail the disposable database clock when the next quote is immediate.
      await repriceClient.query(
        `UPDATE public.price_entries
         SET active = false, valid_to = transaction_timestamp() - interval '1 second', updated_at = statement_timestamp()
         WHERE id = $1::uuid`,
        [skuInfo.price_entry_id],
      );
      await repriceClient.query(
        `INSERT INTO public.price_entries (price_list_id, variant_id, mode, min_qty, unit_price_minor, amount_kind, active, valid_from)
         VALUES ($1::uuid, $2::uuid, 'one_time', 1, $3, 'net', true, transaction_timestamp() - interval '1 second')`,
        [skuInfo.price_list_id, skuInfo.sku_id, newBaseMinor],
      );
      await repriceClient.query('COMMIT');
    } catch (error) {
      await repriceClient.query('ROLLBACK');
      throw error;
    } finally {
      repriceClient.release();
    }

    // Verify a brand-new subscription quote reflects the repriced SKU (higher than agreedP1Minor).
    const postRepriceQuote = await postAction('offer.validate', {
      locale: primaryLocale,
      configuration: usConfig.id,
      country: 'US',
      line1: '100 Market St',
      city: 'San Francisco',
      subdivisionCode: 'CA',
      postalCode: '94105',
      termsRevision: usConfig.legal.revision,
      acquisitionCapability: 'subscription-acquisition.v1',
      cart: { schemaVersion: 1, configuration: usConfig.id, mode: 'subscription', cadenceDays: 30, lines: [{ sku: primarySku, quantity: 1 }] },
    });
    assert.equal(postRepriceQuote.body.ok, true, JSON.stringify(postRepriceQuote.body));
    const newSubUnitMinor = ((postRepriceQuote.body.value!.lines as Array<{ unitMinor: number }>)[0]!).unitMinor;
    assert.ok(newSubUnitMinor > agreedP1Minor, `expected new quote unit price ${newSubUnitMinor} > existing agreed ${agreedP1Minor}`);

    // Verify existing active subscription's agreed renewal unit price stays at P1 (NOT mutated to P2!).
    const { rows: [afterRepriceLine] } = await ownerPool.query<{
      term_unit_minor: string;
      template_unit_minor: string | null;
    }>(
      `SELECT l.unit_amount_minor AS term_unit_minor,
              (SELECT sl.unit_price_minor FROM public.subscription_lines sl WHERE sl.subscription_id = l.subscription_id LIMIT 1) AS template_unit_minor
       FROM public.subscription_renewal_term_lines l
       WHERE l.subscription_id = $1::uuid LIMIT 1`,
      [subRow.id],
    );
    assert.equal(Number(afterRepriceLine!.term_unit_minor), agreedP1Minor, 'active subscription renewal term price must stay locked at P1');
    if (afterRepriceLine!.template_unit_minor !== null) {
      assert.equal(Number(afterRepriceLine!.template_unit_minor), agreedP1Minor, 'active subscription template line must stay locked at P1');
    }

    // --- 4. Buyer signs in and uses 1-click online cancel (CX-1, offerPresentation='off') -> cancellation email ---
    const authReq = await postAction('auth.request', { email: buyerEmail });
    assert.equal(authReq.body.ok, true);
    const identityLog = readFileSync(join(captureDir, 'identity.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { email?: string; token?: string });
    const challenge = [...identityLog].reverse().find(entry => entry.email?.toLowerCase() === buyerEmail.toLowerCase());
    assert.ok(challenge?.token, 'expected captured customer auth challenge token');

    // Verify challenge inside browser context so the browser receives the session cookie.
    const verified = await page.evaluate(async ({ origin, token }) => {
      const res = await fetch(`${origin}/api/actions/auth.verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ token }),
      });
      return res.json();
    }, { origin: usBaseUrl, token: challenge.token });
    assert.equal((verified as { ok: boolean }).ok, true);

    // Open the exact cancel link from the enrollment confirmation email.
    await page.goto(`${usBaseUrl}${routes.account[primaryLocale]}?sub=${subRow.id}#subscriptions`);
    const subCard = page.locator(`[data-subscription="${subRow.id}"]`);
    await expect(subCard).toBeVisible();
    await expect(subCard.locator('[data-save-offer]')).toHaveCount(0);

    // 1-click cancel: clicking Cancel subscription invokes subscription.cancelDirect immediately with zero retention maze!
    const cancelBtn = subCard.getByRole('button', { name: /cancel subscription|anuluj subskrypcję/i });
    await expect(cancelBtn).toBeVisible();
    const cancelPromise = page.waitForResponse(res => res.url().endsWith('/api/actions/subscription.cancelDirect'));
    await cancelBtn.click();
    const cancelResp = await cancelPromise;
    const cancelBody = await cancelResp.json() as { ok: boolean };
    assert.equal(cancelBody.ok, true, JSON.stringify(cancelBody));

    // Confirm subscription transitioned to 'cancelled' in PostgreSQL.
    const { rows: [cancelledRow] } = await ownerPool.query<{ status: string }>(
      'SELECT status FROM public.subscriptions WHERE id = $1::uuid',
      [subRow.id],
    );
    assert.equal(cancelledRow?.status, 'cancelled');

    // Run scheduled care -> cancellation confirmation email written to starter mailbox!
    await runScheduledCare(runtimeUrl, usConfig, { publicOrigin: usBaseUrl, capture: mailboxCapture });
    const noticesAfterCancel = await readCapturedNotices(mailboxDir);
    const cancelledEmail = noticesAfterCancel.find(
      row => row.kind === 'subscription.cancelled' && row.subscriptionId === subRow.id,
    );
    assert.ok(cancelledEmail, 'expected subscription.cancelled confirmation email in mailbox');
    assert.equal(cancelledEmail.subject, { pl: 'Potwierdzenie anulowania subskrypcji', en: 'Subscription cancellation confirmation' }[primaryLocale]);
    assert.match(String(cancelledEmail.body), new RegExp(subRow.id));
    assert.match(String(cancelledEmail.body), /cancelled/i);
    assert.match(String(cancelledEmail.body), /no further recurring charges|żadne kolejne opłaty cykliczne/i);
  } finally {
    if (server) {
      await new Promise<void>(resolveClose => server!.close(() => resolveClose()));
    }
    await bindings?.close();
    await ownerPool?.end().catch(() => {});
    if (adminClient && databaseCreated) {
      await adminClient.query(`DROP DATABASE IF EXISTS ${database}`).catch(async () => {
        await adminClient!.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [database],
        ).catch(() => {});
        await adminClient!.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {});
      });
    }
    await adminClient?.end().catch(() => {});
    if (stateDir) await rm(stateDir, { recursive: true, force: true });
  }
});
