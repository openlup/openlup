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
import { composeNativeBindings } from '../host/native-composition.ts';
import { createOriginPolicy } from '../host/origin-policy.ts';
import { createUsTaxLifecycleBridge, resolveSubscriptionDestinationForTax } from '../host/us-exclusive-tax.ts';
import { listSubscriptionTermsAcceptances } from '../host/acquisition-predecessors.ts';
import { readTaxTransaction } from '../host/tax-transactions.ts';
import { createPrivateCapture } from '../host/private-capture.ts';
import { runScheduledCare, runScheduledRenewal } from '../host/scheduled-renewal.ts';
import { readStarterCatalogueRules } from '../host/editor-catalogue.ts';
import { applyDemoSeed, demonstrationMarker } from '../installation/install.ts';
import { configurations } from '../owned/store.config.ts';
import { subscriptionEditing } from '../owned/subscription-editing.ts';
import { set } from '../shared/policy.ts';
import { routes } from '../shared/routes.ts';
import type { StoreConfig } from '../shared/config.ts';

const PROVIDER_KIND = 'card_gateway';
const WEBHOOK_SECRET = 'whsec_e2e_us_renewal_full_loop_secret';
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

function buildUsFullLoopStoreConfig(): StoreConfig {
  const base = structuredClone(primaryConfig);
  const usId = `${base.id}-us-m3b`;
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
      enabled: true,
      population: `${usId}-renewals`,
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
        installationRef: `starter-demo:${usId}`,
        accountRef: 'acct_test_us_m3b_e2e',
        mode: 'test',
        channelKey: PROVIDER_KIND,
        providerKey: PROVIDER_KIND,
        paymentAccountRef: 'acct_test_us_m3b_e2e',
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

function createOfflineFullLoopCardAdapter(secret: string) {
  let seq = 0;
  const createdIntents: Array<{
    purpose: string;
    providerPaymentRef: string;
    clientSecret: string | null;
    intentRef: string;
    amountMinor: number;
    currency: string;
    orderMode: string | undefined;
    saveForFutureUse: boolean;
    customerRef: string;
    storedMethodRef: string | null;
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
      readback: 'supported',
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
        const isRenewal = input.purpose === 'renewal-unattended';
        const providerPaymentRef = isRenewal
          ? `pi_ren_e2e_${seq}_${randomUUID().slice(0, 8)}`
          : `pi_init_e2e_${seq}_${randomUUID().slice(0, 8)}`;
        const clientSecret = isRenewal ? null : `${providerPaymentRef}_secret_${randomBytes(12).toString('hex')}`;
        const customerRef = input.customerRef ?? `cus_e2e_${(input.clientId ?? randomUUID()).slice(0, 8)}`;
        createdIntents.push({
          purpose: input.purpose,
          providerPaymentRef,
          clientSecret,
          intentRef: input.intentRef,
          amountMinor: input.money.amountMinor,
          currency: input.money.currency,
          orderMode: input.orderMode,
          saveForFutureUse: input.saveForFutureUse === true,
          customerRef,
          storedMethodRef: input.storedMethod?.reference ?? null,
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
              ...(input.saveForFutureUse ? { setupFutureUsage: 'off_session' } : {}),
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
        return {
          identity: input.identity,
          expectedMoney: input.expectedMoney,
          purpose: input.purpose,
          kind: 'pending',
          observedMoney: input.expectedMoney,
          providerOccurredAt: null,
        };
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

async function readCapturedArtifacts(dir: string) {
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

test('US commerce full M1+M2+M3 E2E: NY enrollment -> SKU reprice P1->P2 -> address NY->CA -> net_fixed renewal with CA tax & snapshot reuse -> webhook tax commit -> renewal receipt -> 1-click CX-1 cancel', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== primaryConfig.id, 'Run the full US commerce M1+M2+M3 renewal loop once on a disposable cloned PostgreSQL database');
  test.setTimeout(150_000);

  const usConfig = buildUsFullLoopStoreConfig();
  const entries = JSON.parse(readFileSync('.context/care-browser/fixtures.json', 'utf8')) as CareBrowserFixture[];
  const selected = entries.find(row => row.id === info.project.name && row.baseURL === baseURL) ?? entries.find(row => row.id === info.project.name);
  assert.ok(selected && selected.ownerUrl && selected.runtimeUrl, 'care-browser fixtures.json must provide ownerUrl and runtimeUrl');

  const database = `us_m3b_loop_${randomUUID().replaceAll('-', '')}`;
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
    adminClient.on('error', () => {});
    await adminClient.connect();
    const { rows: [target] } = await adminClient.query<{ marker: string | null }>(
      "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()",
    );
    assert.equal(target?.marker, demonstrationMarker);
    await adminClient.query(`CREATE DATABASE ${database} TEMPLATE catalogue_browser_template`);
    databaseCreated = true;
    await adminClient.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`);

    ownerPool = new pg.Pool({ connectionString: ownerUrl });
    ownerPool.on('error', () => {});
    stateDir = await mkdtemp(join(selected.state, 'starter-us-m3b-e2e-'));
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

    const taxLifecycle = createUsTaxLifecycleBridge({ config: usConfig, ratesBps: { NY: 888, CA: 725 } });
    const { adapter: paymentAdapter, createdIntents } = createOfflineFullLoopCardAdapter(WEBHOOK_SECRET);

    bindings = await composeNativeBindings(runtimeUrl, originPolicy, usConfig, keyring, pubPass, {
      taxLifecycle,
      paymentAdapter,
      paymentRailMode: 'test',
      captureDirectory: captureDir,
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

    // --- 1. Buyer enrolls in governed 30-day US subscription with NY shipping address (8.88% sales tax) ---
    await page.addInitScript(() => {
      window.__openlupPaymentElement = () => ({
        elements() {
          return {
            create() {
              return {
                mount(target) {
                  const box = document.createElement('div');
                  box.setAttribute('data-stub-card-element', 'mounted');
                  box.textContent = 'Card input ready';
                  target.replaceChildren(box);
                },
                unmount() {},
              };
            },
          };
        },
        async confirmPayment() { return {}; },
      });
    });

    const buyerEmail = `us-m3b-loop-${randomUUID().slice(0, 8)}@example.test`;
    await page.goto(`${usBaseUrl}${routes.builder[primaryLocale]}`);
    await page.getByRole('spinbutton').first().fill('1');
    await page.locator('select[name="mode"]').selectOption('subscription');
    await page.locator('select[name="cadenceDays"]').selectOption('30');
    await page.locator('form.builder button[type="submit"]').click();
    await page.goto(`${usBaseUrl}${routes.checkout[primaryLocale]}`);

    const quotePromise = page.waitForResponse(res => res.url().endsWith('/api/actions/offer.validate'));
    await page.locator('input[name="email"]').fill(buyerEmail);
    await page.locator('input[name="firstName"]').fill('Jordan');
    await page.locator('input[name="lastName"]').fill('Subscriber');
    await page.locator('input[name="phone"]').fill('+12125550199');
    await page.locator('input[name="line1"]').fill('350 Fifth Ave');
    await page.locator('input[name="city"]').fill('New York');
    await page.locator('input[name="postalCode"]').fill('10118');
    await page.locator('input[name="subdivisionCode"]').fill('NY');
    await page.locator('input[name="subdivisionCode"]').press('Tab');
    await quotePromise;

    const consentCheckbox = page.locator('input[name="termsAccepted"]');
    const placeOrderBtn = page.locator('button[data-openlup-action="place_order"]');
    await expect(page.locator('[data-rosca-disclosure]')).toBeVisible();
    await expect(consentCheckbox).not.toBeChecked();
    await expect(page.locator('[data-payment-element-host]')).toBeHidden();

    await consentCheckbox.check();
    await expect(placeOrderBtn).toBeEnabled();
    const createPromise = page.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
    await placeOrderBtn.click();
    const createBody = await (await createPromise).json() as {
      ok: boolean;
      value?: { orderRef: string; total?: { amountMinor: number; currency: string } };
    };
    assert.equal(createBody.ok, true, JSON.stringify(createBody));
    const initialOrderId = createBody.value!.orderRef;
    const initialPayableMinor = createBody.value!.total!.amountMinor;
    assert.equal(createdIntents.length, 1);
    const initialIntent = createdIntents[0]!;
    assert.equal(initialIntent.saveForFutureUse, true);
    assert.equal(initialIntent.amountMinor, initialPayableMinor);

    await expect(page.locator('[data-stub-card-element="mounted"]')).toBeVisible();
    await page.locator('[data-payment-element-confirm]').click();
    await expect(page.locator('[data-openlup-state="awaiting_authority"]')).toBeVisible();

    const savedPaymentMethodRef = `pm_e2e_m3b_${randomUUID().slice(0, 8)}`;
    const initialWebhookPayload = JSON.stringify({
      id: `evt_init_paid_${randomUUID().slice(0, 8)}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: initialIntent.providerPaymentRef,
      intentRef: initialIntent.intentRef,
      amountMinor: initialPayableMinor,
      currency: 'USD',
      customerRef: initialIntent.customerRef,
      paymentMethodRef: savedPaymentMethodRef,
      setupFutureUsage: 'off_session',
    });
    const initWh1 = await page.request.post(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      headers: { 'content-type': 'application/json', ...createSignedWebhookHeaders(initialWebhookPayload) },
      data: initialWebhookPayload,
    });
    assert.equal(initWh1.status(), 200, await initWh1.text());
    // Duplicate initial webhook replay -> single tax commit!
    const initWh2 = await page.request.post(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      headers: { 'content-type': 'application/json', ...createSignedWebhookHeaders(initialWebhookPayload) },
      data: initialWebhookPayload,
    });
    assert.equal(initWh2.status(), 200);
    await expect(page.locator('[data-openlup-state="paid"]')).toBeVisible({ timeout: 15_000 });

    const initialTaxTx = await readTaxTransaction(ownerPool, initialOrderId);
    assert.equal(initialTaxTx?.status, 'committed');
    assert.equal(taxLifecycle.stats().commits, 1);

    const { rows: [subRow] } = await ownerPool.query<{
      id: string;
      client_id: string;
      status: string;
      cadence_days: number;
      pricing_mode: string;
      agreed_unit_minor: string;
      shipping_minor: string;
    }>(
      `SELECT s.id, s.client_id, s.status, s.cadence_days,
              public.subscription_renewal_purchase_terms(s.id)#>>'{renewalTerms,pricingMode}' AS pricing_mode,
              l.unit_amount_minor AS agreed_unit_minor,
              COALESCE((public.subscription_renewal_purchase_terms(s.id)->>'shippingAmountMinor')::bigint, 0) AS shipping_minor
       FROM public.subscriptions s
       JOIN public.subscription_renewal_term_lines l ON l.subscription_id = s.id
       JOIN public.clients c ON c.id = s.client_id
       WHERE lower(c.email) = lower($1)
       LIMIT 1`,
      [buyerEmail],
    );
    assert.ok(subRow);
    assert.equal(subRow.status, 'active');
    assert.equal(subRow.cadence_days, 30);
    assert.equal(subRow.pricing_mode, 'net_fixed');
    const agreedP1Minor = Number(subRow.agreed_unit_minor);
    const agreedShippingMinor = Number(subRow.shipping_minor);
    assert.ok(agreedP1Minor > 0);

    const acceptances = await listSubscriptionTermsAcceptances(ownerPool, {
      clientId: subRow.client_id,
      orderId: initialOrderId,
      subscriptionId: subRow.id,
    });
    assert.equal(acceptances.length, 1);

    const mailboxCapture = createPrivateCapture(mailboxDir);
    await runScheduledCare(runtimeUrl, usConfig, { publicOrigin: usBaseUrl, capture: mailboxCapture });
    const enrollNotices = await readCapturedArtifacts(mailboxDir);
    assert.ok(enrollNotices.some(row => row.kind === 'subscription.created' && row.subscriptionId === subRow.id));

    // --- 2. Admin reprices SKU from P1 to P2 -> new one_time buyers see P2, subscriber keeps agreed P1 ---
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
    const oldOneTimeMinor = Number(skuInfo.base_unit_minor);
    const newOneTimeP2Minor = oldOneTimeMinor + 700;
    const repriceDb = await ownerPool.connect();
    try {
      await repriceDb.query('BEGIN');
      await repriceDb.query(
        `UPDATE public.price_entries SET active = false, valid_to = statement_timestamp() - interval '1 second', updated_at = statement_timestamp() WHERE id = $1::uuid`,
        [skuInfo.price_entry_id],
      );
      await repriceDb.query(
        `INSERT INTO public.price_entries (price_list_id, variant_id, mode, min_qty, unit_price_minor, amount_kind, active, valid_from)
         VALUES ($1::uuid, $2::uuid, 'one_time', 1, $3, 'net', true, statement_timestamp() - interval '1 second')`,
        [skuInfo.price_list_id, skuInfo.sku_id, newOneTimeP2Minor],
      );
      await repriceDb.query('COMMIT');
    } catch (error) {
      await repriceDb.query('ROLLBACK');
      throw error;
    } finally {
      repriceDb.release();
    }

    const oneTimeQuoteAfterReprice = await postAction('offer.validate', {
      locale: primaryLocale,
      configuration: usConfig.id,
      country: 'US',
      subdivisionCode: 'CA',
      termsRevision: usConfig.legal.revision,
      cart: { schemaVersion: 1, configuration: usConfig.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: primarySku, quantity: 1 }] },
    });
    assert.equal(oneTimeQuoteAfterReprice.body.ok, true, JSON.stringify(oneTimeQuoteAfterReprice.body));
    const newOneTimeQuotedUnit = ((oneTimeQuoteAfterReprice.body.value!.lines as Array<{ unitMinor: number }>)[0]!).unitMinor;
    assert.equal(newOneTimeQuotedUnit, newOneTimeP2Minor, 'new one_time buyers must see repriced P2');

    // --- 3. Subscriber signs in and updates shipping address (subscription.address) from NY -> CA ---
    const authReq = await postAction('auth.request', { email: buyerEmail });
    assert.equal(authReq.body.ok, true);
    const identityLog = readFileSync(join(captureDir, 'identity.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { email?: string; token?: string });
    const challenge = [...identityLog].reverse().find(entry => entry.email?.toLowerCase() === buyerEmail.toLowerCase());
    assert.ok(challenge?.token);

    const verified = await page.evaluate(async ({ origin, token }) => {
      const res = await fetch(`${origin}/api/actions/auth.verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ token }),
      });
      return res.json();
    }, { origin: usBaseUrl, token: challenge.token });
    assert.equal((verified as { ok: boolean }).ok, true);

    await page.goto(`${usBaseUrl}${routes.account[primaryLocale]}?sub=${subRow.id}`);
    const addressSection = page.locator('form').filter({ has: page.locator('input[name="subscriptionRef"]') }).first();
    await expect(addressSection.locator('input[name="subdivisionCode"]')).toBeVisible();
    await addressSection.locator('input[name="subscriptionRef"]').fill(subRow.id);
    await addressSection.locator('input[name="recipientName"]').fill('Jordan Subscriber');
    await addressSection.locator('input[name="line1"]').fill('1 Market St');
    await addressSection.locator('input[name="postalCode"]').fill('94105');
    await addressSection.locator('input[name="city"]').fill('San Francisco');
    await addressSection.locator('input[name="subdivisionCode"]').fill('CA');
    await addressSection.locator('input[name="phone"]').fill('+14155550199');
    const addrRespPromise = page.waitForResponse(res => res.url().endsWith('/api/actions/subscription.address'));
    await addressSection.locator('button[type="submit"]').click();
    const addrBody = await (await addrRespPromise).json() as { ok: boolean; value?: { outcome: string; subdivisionCode?: string } };
    assert.equal(addrBody.ok, true, JSON.stringify(addrBody));
    assert.equal(addrBody.value?.outcome, 'applied_from_next_parcel');
    assert.equal(addrBody.value?.subdivisionCode, 'CA');

    const resolvedDest = await resolveSubscriptionDestinationForTax(ownerPool, subRow.id);
    assert.equal(resolvedDest?.subdivisionCode, 'CA');
    assert.equal(resolvedDest?.city, 'San Francisco');

    // --- 4. Scheduled renewal runs for due cycle: CA tax on locked P1 + snapshot reuse (0 23505) + webhook -> tax commit + receipt ---
    const dueCycleAt = new Date(Date.now() - 2 * 60_000).toISOString();
    await ownerPool.query(
      `UPDATE public.subscription_cycles
          SET scheduled_at = $2::timestamptz - interval '30 days', updated_at = now()
        WHERE subscription_id = $1::uuid`,
      [subRow.id, dueCycleAt],
    );
    await ownerPool.query(
      'UPDATE public.subscriptions SET next_cycle_at = $2::timestamptz, updated_at = now() WHERE id = $1::uuid',
      [subRow.id, dueCycleAt],
    );

    // Expected dynamic CA (7.25%) tax on ORIGINAL agreed P1 + shipping (NOT repriced P2, NOT NY 8.88%!)
    const expectedCaTaxOnLine = Math.round((agreedP1Minor * 725) / 10_000);
    const expectedCaTaxOnShipping = Math.round((agreedShippingMinor * 725) / 10_000);
    const expectedCaTaxTotal = expectedCaTaxOnLine + expectedCaTaxOnShipping;
    const expectedCaRenewalTotal = agreedP1Minor + agreedShippingMinor + expectedCaTaxTotal;
    const nyTaxOnP1 = Math.round((agreedP1Minor * 888) / 10_000) + Math.round((agreedShippingMinor * 888) / 10_000);
    assert.notEqual(expectedCaTaxTotal, nyTaxOnP1, 'CA 7.25% tax must differ from NY 8.88% tax');

    // Run #1: computes CA tax on P1, creates renewal order + pending tax_transactions, dispatches off-session charge!
    const renewalRun1 = await runScheduledRenewal(runtimeUrl, usConfig, {
      paymentAdapter,
      paymentRailMode: 'test',
      taxLifecycle,
      capture: mailboxCapture,
      publicOrigin: usBaseUrl,
    });
    const run1Rows = (renewalRun1 as { renewals?: Array<{ subscriptionId: string; status: string; reason: string | null }> }).renewals ?? [];
    const subRun1 = run1Rows.find(row => row.subscriptionId === subRow.id);
    assert.ok(subRun1, `expected renewal row for ${subRow.id}, got ${JSON.stringify(renewalRun1)}`);
    assert.equal(subRun1.status, 'awaiting_provider', JSON.stringify(subRun1));

    const renewalIntents = createdIntents.filter(intent => intent.purpose === 'renewal-unattended');
    assert.equal(renewalIntents.length, 1);
    const renewalIntent = renewalIntents[0]!;
    assert.equal(renewalIntent.amountMinor, expectedCaRenewalTotal, 'off-session renewal must charge agreed P1 + shipping + dynamic CA tax');
    assert.equal(renewalIntent.storedMethodRef, savedPaymentMethodRef);
    assert.equal(renewalIntent.customerRef, initialIntent.customerRef);

    const { rows: [opRow] } = await ownerPool.query<{
      id: string;
      state: string;
      order_id: string;
      tax_minor: number;
      total_amount_minor: string;
      tax_calculation_id: string | null;
      pricing_mode: string | null;
      cycle_snapshot: Record<string, unknown>;
    }>(
      `SELECT op.id, op.state, o.id AS order_id, o.tax_minor, o.total_amount_minor, o.tax_calculation_id,
              op.cycle_snapshot->>'pricingMode' AS pricing_mode, op.cycle_snapshot
       FROM public.subscription_renewal_operations op
       JOIN public.commerce_orders o ON o.renewal_operation_id = op.id
       WHERE op.subscription_id = $1::uuid
       ORDER BY op.created_at DESC LIMIT 1`,
      [subRow.id],
    );
    assert.ok(opRow);
    assert.equal(opRow.state, 'attempt_prepared');
    assert.equal(opRow.pricing_mode, 'net_fixed');
    assert.equal(Number(opRow.tax_minor), expectedCaTaxTotal);
    assert.equal(Number(opRow.total_amount_minor), expectedCaRenewalTotal);
    assert.ok(opRow.tax_calculation_id);

    const pendingRenewalTaxTx = await readTaxTransaction(ownerPool, opRow.order_id);
    assert.equal(pendingRenewalTaxTx?.status, 'pending');
    assert.equal(pendingRenewalTaxTx?.taxCalculationId, opRow.tax_calculation_id);

    // Run #2 (retry/replay after lease expires, before webhook): MUST reuse non-terminal cycle_snapshot with ZERO 23505 and ZERO duplicate charge!
    await ownerPool.query(
      "UPDATE public.subscription_renewal_operations SET claimed_at = now() - interval '10 minutes', lease_expires_at = now() - interval '1 minute' WHERE id = $1::uuid",
      [opRow.id],
    );
    const renewalRun2 = await runScheduledRenewal(runtimeUrl, usConfig, {
      paymentAdapter,
      paymentRailMode: 'test',
      taxLifecycle,
      capture: mailboxCapture,
      publicOrigin: usBaseUrl,
    });
    const run2Rows = (renewalRun2 as { renewals?: Array<{ subscriptionId: string; status: string }> }).renewals ?? [];
    const subRun2 = run2Rows.find(row => row.subscriptionId === subRow.id);
    assert.ok(subRun2);
    assert.equal(subRun2.status, 'awaiting_provider');
    assert.equal(createdIntents.filter(intent => intent.purpose === 'renewal-unattended').length, 1, 'retry must NOT dispatch duplicate off-session charge');

    // Deliver signed payment.succeeded webhook for the off-session renewal -> settles order, advances next_cycle_at, commits CA tax!
    const renewalWebhookPayload = JSON.stringify({
      id: `evt_ren_paid_${randomUUID().slice(0, 8)}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: renewalIntent.providerPaymentRef,
      intentRef: renewalIntent.intentRef,
      amountMinor: expectedCaRenewalTotal,
      currency: 'USD',
      customerRef: renewalIntent.customerRef,
      paymentMethodRef: savedPaymentMethodRef,
    });
    const renWh1 = await page.request.post(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      headers: { 'content-type': 'application/json', ...createSignedWebhookHeaders(renewalWebhookPayload) },
      data: renewalWebhookPayload,
    });
    assert.equal(renWh1.status(), 200, await renWh1.text());

    // Duplicate signed webhook replay -> SINGLE tax commit (total commits = 2: 1 initial NY + 1 renewal CA)!
    const renWh2 = await page.request.post(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      headers: { 'content-type': 'application/json', ...createSignedWebhookHeaders(renewalWebhookPayload) },
      data: renewalWebhookPayload,
    });
    assert.equal(renWh2.status(), 200, await renWh2.text());
    assert.equal(taxLifecycle.stats().commits, 2, 'duplicate renewal webhook replay must never double-commit tax');

    const committedRenewalTaxTx = await readTaxTransaction(ownerPool, opRow.order_id);
    assert.equal(committedRenewalTaxTx?.status, 'committed');
    assert.ok(committedRenewalTaxTx?.providerTransactionRef);

    const { rows: [afterRenewal] } = await ownerPool.query<{
      op_state: string;
      order_status: string;
      next_cycle_at: string;
    }>(
      `SELECT op.state AS op_state, o.status AS order_status,
              to_char(s.next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_cycle_at
       FROM public.subscription_renewal_operations op
       JOIN public.commerce_orders o ON o.id = $2::uuid
       JOIN public.subscriptions s ON s.id = op.subscription_id
       WHERE op.id = $1::uuid`,
      [opRow.id, opRow.order_id],
    );
    assert.equal(afterRenewal?.op_state, 'succeeded');
    assert.equal(afterRenewal?.order_status, 'paid');
    assert.ok(Date.parse(afterRenewal!.next_cycle_at) > Date.parse(dueCycleAt) + 29 * 86_400_000, 'next_cycle_at must advance by 30 days');

    // Flush paid mail outbox -> verify MA/MC per-charge renewal receipt captured in mailbox!
    await runScheduledRenewal(runtimeUrl, usConfig, {
      paymentAdapter,
      paymentRailMode: 'test',
      taxLifecycle,
      capture: mailboxCapture,
      publicOrigin: usBaseUrl,
    });
    const allMailboxRecords = await readCapturedArtifacts(mailboxDir);
    const renewalReceipt = allMailboxRecords.find(
      row => row.kind === 'order_paid' && String(row.orderId).endsWith(opRow.order_id),
    );
    assert.ok(renewalReceipt, `expected per-charge renewal receipt for ${opRow.order_id}, got ${JSON.stringify(allMailboxRecords)}`);
    assert.match(String(renewalReceipt.subject), /renewal receipt|odnowienia subskrypcji/i);
    const receiptBody = String(renewalReceipt.body);
    assert.match(receiptBody, /(Sales tax|Podatek) \(CA\)/);
    assert.match(receiptBody, /30/);
    assert.ok(receiptBody.includes(afterRenewal!.next_cycle_at), 'renewal receipt must show next scheduled renewal date');
    const cancelLinkPattern = `${routes.account[primaryLocale]}?sub=${subRow.id}#subscriptions`;
    assert.ok(receiptBody.includes(cancelLinkPattern), 'renewal receipt must contain 1-click cancel link');

    // Verify ZERO dunning cases were ever created for this net_fixed subscription!
    const { rows: [dunningCount] } = await ownerPool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM public.subscription_dunning_cases WHERE subscription_id = $1::uuid',
      [subRow.id],
    );
    assert.equal(Number(dunningCount?.count ?? 0), 0);

    // --- 5. Buyer clicks 1-click online cancel (CX-1) from the renewal receipt link -> cancelled + email ---
    await page.goto(`${usBaseUrl}${cancelLinkPattern}`);
    const subCard = page.locator(`[data-subscription="${subRow.id}"]`);
    await expect(subCard).toBeVisible();
    await expect(subCard.locator('[data-save-offer]')).toHaveCount(0);

    const cancelRespPromise = page.waitForResponse(res => res.url().endsWith('/api/actions/subscription.cancelDirect'));
    await subCard.getByRole('button', { name: /cancel subscription|anuluj subskrypcję/i }).click();
    const cancelBody = await (await cancelRespPromise).json() as { ok: boolean };
    assert.equal(cancelBody.ok, true);
    await expect(subCard.locator('[data-care-state="cancelled"]')).toBeVisible({ timeout: 10_000 });

    const { rows: [cancelledRow] } = await ownerPool.query<{ status: string }>(
      'SELECT status FROM public.subscriptions WHERE id = $1::uuid',
      [subRow.id],
    );
    assert.equal(cancelledRow?.status, 'cancelled');

    await runScheduledCare(runtimeUrl, usConfig, { publicOrigin: usBaseUrl, capture: mailboxCapture });
    const finalMailboxRecords = await readCapturedArtifacts(mailboxDir);
    const cancelledEmail = finalMailboxRecords.find(
      row => row.kind === 'subscription.cancelled' && row.subscriptionId === subRow.id,
    );
    assert.ok(cancelledEmail, 'expected subscription.cancelled confirmation email in mailbox');
  } finally {
    if (server) {
      const closing = new Promise<void>(resolve => server!.close(() => resolve()));
      server.closeIdleConnections();
      server.closeAllConnections?.();
      await closing.catch(() => {});
    }
    if (bindings) await bindings.close().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    if (stateDir) await rm(stateDir, { recursive: true, force: true }).catch(() => {});
    if (adminClient && databaseCreated) {
      await adminClient.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {});
    }
    if (adminClient) await adminClient.end().catch(() => {});
  }
});
