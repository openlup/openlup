import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { inspectCommerceMoneyLimitsV2, installCommerceMoneyLimitsV2 } from '@openlup/platform/commerce/server';
import { brandTransientSecret } from '@openlup/platform/payments';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { applyTaxCoverageRevision } from '@openlup/platform/tax';
import { createApplication, buildContentSecurityPolicy } from '../host/server.ts';
import { bindOfflineCardElement, offlineCardModule } from './card-payment-element.ts';
import { composeNativeBindings } from '../host/native-composition.ts';
import { createOriginPolicy } from '../host/origin-policy.ts';
import { readQuoteAcceptanceKeyring } from '../host/quote-secret.ts';
import { createUsTaxLifecycleBridge } from '../host/us-exclusive-tax.ts';
import {
  demonstrationMarker,
  prepareDemonstrationQuoteKey,
  provisionDemonstrationPublicationPassword,
} from '../installation/install.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { productPath, routes } from '../shared/routes.ts';
import type { StoreConfig } from '../shared/config.ts';
import { fillBuyer } from './buyer.ts';

type Fixture = { id: string; baseURL: string; ownerUrl?: string; runtimeUrl?: string; state?: string };

const PROVIDER_KIND = 'card_gateway';
const WEBHOOK_SECRET = 'whsec_e2e_card_gateway_secret';

function buildUsCardStoreConfig(base: StoreConfig): StoreConfig {
  const cloned = structuredClone(base);
  return {
    ...cloned,
    market: { ...cloned.market, country: 'US', currency: 'USD', timezone: 'America/New_York' },
    offer: {
      ...cloned.offer,
      shippingMinor: 500,
      freeShippingFromMinor: 10_000,
      products: cloned.offer.products.map(product => ({
        ...product,
        unitPrice: { amountMinor: product.unitPrice.amountMinor, currency: 'USD' },
      })),
    },
    purchase: {
      ...cloned.purchase,
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'US destination sales tax' },
      taxBasis: 'tax_exclusive',
      taxExclusive: {
        installationRef: `starter-demo:${cloned.id}`,
        accountRef: 'acct_test_us_e2e',
        mode: 'test',
        channelKey: PROVIDER_KIND,
        providerKey: PROVIDER_KIND,
        paymentAccountRef: 'acct_test_us_e2e',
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

function createOfflineCardGatewayAdapter(secret: string) {
  let seq = 0;
  const settledRefs = new Set<string>();
  const createdIntents: Array<{
    providerPaymentRef: string;
    clientSecret: string;
    intentRef: string;
    amountMinor: number;
    currency: string;
    paymentMethodTypes: readonly string[];
    captureMethod: 'automatic';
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
      unattended: 'unsupported',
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
      },
      async execute(input) {
        seq += 1;
        const providerPaymentRef = `pi_e2e_${seq}_${randomUUID().slice(0, 8)}`;
        const clientSecret = `${providerPaymentRef}_secret_${randomBytes(12).toString('hex')}`;
        createdIntents.push({
          providerPaymentRef,
          clientSecret,
          intentRef: input.intentRef,
          amountMinor: input.money.amountMinor,
          currency: input.money.currency,
          paymentMethodTypes: ['card'],
          captureMethod: 'automatic',
        });
        return {
          outcome: { kind: 'attempt', status: 'sent_to_provider' },
          dispatch: { kind: 'dispatched', providerPaymentRef },
          handoff: { kind: 'client-confirmed', payload: brandTransientSecret(clientSecret) },
          diagnostics: { webhookExpected: true, recoveryRequired: false },
          persistence: {
            providerSessionId: providerPaymentRef,
            nextActionKind: 'sca_required',
            requestPayload: {
              paymentMethodTypes: ['card'],
              captureMethod: 'automatic',
              amountMinor: input.money.amountMinor,
              currency: input.money.currency,
            },
            responsePayload: {
              providerStatus: 'requires_payment_method',
              providerAttemptId: providerPaymentRef,
              providerSessionIdPresent: true,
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
          type: 'payment.succeeded' | 'payment.refunded';
          createdAt: string;
          providerPaymentRef: string;
          intentRef: string;
          amountMinor: number;
          currency: string;
          refundedMinor?: number;
          chargeId?: string;
        };
        const money = { amountMinor: parsed.amountMinor, currency: parsed.currency };
        const base = {
          provider: PROVIDER_KIND,
          providerEventId: parsed.id,
          providerOccurredAt: parsed.createdAt,
          kind: 'money' as const,
          providerPaymentRef: parsed.providerPaymentRef,
          intentRef: parsed.intentRef,
          attemptRef: null,
          outcome: parsed.type === 'payment.succeeded' ? ('succeeded' as const) : ('refunded' as const),
          money,
          ...(parsed.type === 'payment.refunded'
            ? {
              refund: {
                kind: 'event-delta' as const,
                operationId: parsed.chargeId ?? `ch_${parsed.id}`,
                originalPaymentMoney: money,
                refundedMoney: { amountMinor: parsed.refundedMinor ?? parsed.amountMinor, currency: parsed.currency },
              },
            }
            : {}),
        };
        const fingerprint = createHash('sha256').update(JSON.stringify(base)).digest('hex');
        if (parsed.type === 'payment.succeeded' || parsed.type === 'payment.refunded') {
          settledRefs.add(parsed.providerPaymentRef);
        }
        return {
          ...base,
          fingerprint,
          ...(parsed.type === 'payment.succeeded' ? { capturedAmountBasis: 'provider_capture_v1' as const } : {}),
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
        const intent = createdIntents.find(item => item.providerPaymentRef === input.identity.providerPaymentRef);
        if (!intent) {
          return { identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose, kind: 'unknown', reason: 'indeterminate' };
        }
        if (settledRefs.has(intent.providerPaymentRef)) {
          return {
            identity: input.identity,
            expectedMoney: input.expectedMoney,
            purpose: input.purpose,
            kind: 'succeeded',
            observedMoney: { amountMinor: intent.amountMinor, currency: intent.currency },
            providerOccurredAt: null,
            capturedAmountBasis: 'provider_capture_v1',
          };
        }
        const includeHandoff = input.purpose === 'active_checkout'
          && intent.amountMinor === input.expectedMoney.amountMinor
          && intent.currency === input.expectedMoney.currency;
        return {
          identity: input.identity,
          expectedMoney: input.expectedMoney,
          purpose: input.purpose,
          kind: 'pending',
          observedMoney: { amountMinor: intent.amountMinor, currency: intent.currency },
          providerOccurredAt: null,
          ...(includeHandoff
            ? { handoff: { kind: 'client-confirmed' as const, payload: brandTransientSecret(intent.clientSecret) } }
            : {}),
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

async function seedUsExclusiveOverlay(ownerPool: pg.Pool, usConfig: StoreConfig): Promise<void> {
  const cfg = usConfig.purchase.taxExclusive;
  assert.ok(cfg, 'expected taxExclusive configuration');

  await ownerPool.query(
    `INSERT INTO public.commerce_settings (key, value_text)
     VALUES ('settlement_region', 'US'), ('settlement_currency', 'USD')
     ON CONFLICT (key) DO UPDATE SET value_text = EXCLUDED.value_text`,
  );

  await ownerPool.query(
    `UPDATE public.price_lists SET status = 'archived'
     WHERE region_code = 'US' AND currency = 'USD' AND status = 'active'`,
  );

  const priceListId = randomUUID();
  await ownerPool.query(
    `INSERT INTO public.price_lists (id, name, region_code, currency, status, amount_basis, valid_from)
     VALUES ($1::uuid, 'US Tax Exclusive E2E', 'US', 'USD', 'active', 'tax_exclusive', now() - interval '1 day')`,
    [priceListId],
  );

  const { rows: skuRows } = await ownerPool.query<{ id: string; sku: string }>(
    `SELECT id, sku FROM public.catalog_skus WHERE status = 'active' AND sellable_standalone = true`,
  );
  const skuIdByCode = new Map(skuRows.map(row => [row.sku, row.id]));
  for (const product of usConfig.offer.products) {
    const variantId = skuIdByCode.get(product.sku);
    assert.ok(variantId, `expected seeded catalog_skus row for ${product.sku}`);
    await ownerPool.query(
      `INSERT INTO public.price_entries
         (id, price_list_id, variant_id, mode, min_qty, unit_price_minor, amount_kind, active, valid_from)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'one_time', 1, $4, 'net', true, now() - interval '1 day')`,
      [randomUUID(), priceListId, variantId, product.unitPrice.amountMinor],
    );
  }

  const limitsTuple = {
    installationRef: cfg.installationRef,
    channelKey: cfg.channelKey,
    methodKey: 'card',
    providerKey: cfg.providerKey,
    accountRef: cfg.paymentAccountRef,
    mode: cfg.mode,
    currency: usConfig.market.currency,
  };
  const existingLimits = await inspectCommerceMoneyLimitsV2(ownerPool, limitsTuple);
  if (!existingLimits.present) {
    const installed = await installCommerceMoneyLimitsV2(ownerPool, {
      expectedRevision: null,
      value: {
        schemaVersion: 2,
        ...limitsTuple,
        profileRef: 'standard',
        minMinor: 50,
        maxMinor: 99_999_999,
        active: true,
      },
    });
    assert.notEqual(installed.kind, 'refused');
  }

  const recordedAt = '2026-01-01T00:00:00.000Z';
  const coverage = await applyTaxCoverageRevision(ownerPool, {
    expectedHead: null,
    document: {
      installationRef: cfg.installationRef,
      accountRef: cfg.accountRef,
      actorRef: 'starter-installer',
      coverage: {
        schemaVersion: 1,
        accountRef: cfg.accountRef,
        revision: 'us-ny-ca-v1',
        declarations: cfg.registeredSubdivisions.map(raw => {
          const clean = raw.trim().toUpperCase();
          const jurisdiction = clean.startsWith('US-') ? clean : `US-${clean}`;
          return {
            jurisdiction,
            taxKind: 'sales_tax',
            status: 'registered' as const,
            effective: { from: '2020-01-01T00:00:00.000Z' },
            actorRef: 'starter-installer',
            recordedAt,
          };
        }),
      },
    },
  });
  assert.equal('kind' in coverage && coverage.kind === 'refused', false);
}

test.use({ storageState: { cookies: [], origins: [] } });

test('US tax-exclusive M2-A2+B E2E: card-only Payment Element, CSP, signed webhook ingress, idempotent tax commit & full-refund reversal, partial-refund no-op', async ({ page, baseURL }, info) => {
  const entries = JSON.parse(readFileSync('.context/care-browser/fixtures.json', 'utf8')) as Fixture[];
  assert.ok(entries.length > 0, 'expected care-browser fixtures');
  test.skip(info.project.name !== entries[0]!.id, 'Run the US card webhook + tax lifecycle E2E once against a cloned template database');
  test.setTimeout(120_000);

  const selected = entries.find(row => row.id === info.project.name && row.baseURL === baseURL);
  assert.ok(selected && selected.ownerUrl && selected.runtimeUrl && selected.state);

  const baseConfig = selectConfiguration(selected.id);
  const usConfig = buildUsCardStoreConfig(baseConfig);
  const firstProduct = usConfig.offer.products[0]!;
  const locale = usConfig.market.defaultLocale;
  const orderQuantity = Math.max(1, usConfig.offer.minUnits);
  const formatUsd = (amountMinor: number) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(amountMinor / 100);

  const admin = new pg.Client({ connectionString: selected.ownerUrl });
  const database = 'card_webhook_tax_' + randomUUID().replaceAll('-', '');
  const ownerUrl = new URL(selected.ownerUrl);
  const runtimeUrl = new URL(selected.runtimeUrl);
  ownerUrl.pathname = '/' + database;
  runtimeUrl.pathname = ownerUrl.pathname;

  let databaseCreated = false;
  let ownerPool: pg.Pool | undefined;
  let stateDir: string | undefined;
  let bindings: Awaited<ReturnType<typeof composeNativeBindings>> | undefined;
  let server: ReturnType<typeof createApplication> | undefined;

  await admin.connect();
  try {
    const { rows: [target] } = await admin.query<{ marker: string | null }>(
      "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()",
    );
    assert.equal(target?.marker, demonstrationMarker);
    await admin.query(`CREATE DATABASE ${database} TEMPLATE catalogue_browser_template`);
    databaseCreated = true;
    await admin.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`);

    stateDir = await mkdtemp(join(selected.state, 'card-webhook-'));
    ownerPool = new pg.Pool({ connectionString: ownerUrl.href });
    await seedUsExclusiveOverlay(ownerPool, usConfig);

    const keyFile = await prepareDemonstrationQuoteKey(ownerPool, stateDir);
    const keyring = await readQuoteAcceptanceKeyring(keyFile);
    // Reuse the fixture's publication password so the shared cluster role password stays intact.
    const existingPubPassFile = join(selected.state, 'publication-password');
    const pubPassFile = existsSync(existingPubPassFile)
      ? existingPubPassFile
      : join(stateDir, 'publication-password');
    if (!existsSync(pubPassFile)) {
      await provisionDemonstrationPublicationPassword(ownerPool, pubPassFile);
    }
    const pubPass = readFileSync(pubPassFile, 'utf8').trim();

    const port = await loopbackPort();
    const usBaseUrl = `http://127.0.0.1:${port}`;
    const originPolicy = createOriginPolicy(usConfig, port);

    const taxLifecycle = createUsTaxLifecycleBridge({ config: usConfig, ratesBps: { NY: 888, CA: 725 } });
    const { adapter: paymentAdapter, createdIntents } = createOfflineCardGatewayAdapter(WEBHOOK_SECRET);
    const paymentCsp = {
      scriptSrc: ['https://js.gateway.example'],
      frameSrc: ['https://js.gateway.example', 'https://hooks.gateway.example'],
      connectSrc: ['https://api.gateway.example', 'https://telemetry.gateway.example'],
      imgSrc: ['https://*.gateway.example'],
    };

    bindings = await composeNativeBindings(runtimeUrl.href, originPolicy, usConfig, keyring, pubPass, {
      captureDirectory: join(stateDir, 'captured-messages'),
      taxLifecycle,
      paymentAdapter,
      paymentRailMode: 'test',
      paymentElement: { modulePath: offlineCardModule, csp: paymentCsp },
    });
    server = createApplication(bindings, usConfig, port);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');

    await bindOfflineCardElement(page);

    // Verify CSP header on page response reflects active Payment Element policy while keeping strict framing/form locks.
    const pageResp = await page.goto(`${usBaseUrl}${productPath(firstProduct.slug, locale)}`);
    assert.ok(pageResp);
    assert.equal(pageResp.headers()['content-security-policy'], buildContentSecurityPolicy(paymentCsp));

    const unitMinor = firstProduct.unitPrice.amountMinor;
    const subtotalMinor = unitMinor * orderQuantity;
    const shippingMinor = subtotalMinor >= usConfig.offer.freeShippingFromMinor ? 0 : usConfig.offer.shippingMinor;

    // Helper to place a US exclusive-tax card order in the real browser and confirm Payment Element.
    async function placeAndConfirmCardOrder(subdivision: 'CA' | 'NY', rateBps: number) {
      await page.goto(`${usBaseUrl}${productPath(firstProduct.slug, locale)}`);
      const qtyInput = page.locator('article.product-detail input[name="quantity"]');
      await qtyInput.fill(String(orderQuantity));
      await page.locator('article.product-detail button').click();
      await page.goto(`${usBaseUrl}${routes.checkout[locale]}`);

      const subdivisionInput = page.locator('input[name="subdivisionCode"]');
      await expect(subdivisionInput).toBeVisible();
      await fillBuyer(page, 'customer@example.test');
      if ((await subdivisionInput.inputValue()).trim().toUpperCase() === subdivision) {
        await subdivisionInput.fill('');
      }
      const quotePromise = page.waitForResponse(res => {
        if (!res.url().endsWith('/api/actions/offer.validate')) return false;
        const reqBody = res.request().postDataJSON() as { subdivisionCode?: string } | null;
        return reqBody?.subdivisionCode?.trim().toUpperCase() === subdivision;
      });
      await subdivisionInput.fill(subdivision);
      await subdivisionInput.press('Tab');
      const quoteResp = await quotePromise;
      const quoteBody = await quoteResp.json() as {
        ok: boolean;
        value?: {
          currency: string;
          taxIncluded: boolean;
          subtotalMinor: number;
          shippingMinor: number;
          taxMinor: number;
          totalMinor: number;
        };
      };
      assert.equal(quoteBody.ok, true, JSON.stringify(quoteBody));
      const quote = quoteBody.value!;
      assert.equal(quote.currency, 'USD');
      assert.equal(quote.taxIncluded, false);
      assert.equal(quote.subtotalMinor, subtotalMinor);
      assert.equal(quote.shippingMinor, shippingMinor);
      const expectedTaxMinor = Math.round(((subtotalMinor + shippingMinor) * rateBps) / 10_000);
      assert.ok(Math.abs(quote.taxMinor - expectedTaxMinor) <= 1, `unexpected tax ${quote.taxMinor} vs ${expectedTaxMinor}`);
      assert.equal(quote.totalMinor, subtotalMinor + shippingMinor + quote.taxMinor);

      await expect(page.locator('.summary')).toContainText(formatUsd(quote.taxMinor));
      await expect(page.locator('.summary')).toContainText(formatUsd(quote.totalMinor));

      await page.locator('input[name="termsAccepted"]').check();
      const createPromise = page.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
      await page.locator('button[type="submit"]').click();
      const createResp = await createPromise;
      const createReq = createResp.request();
      const idempotencyKey = createReq.headers()['idempotency-key'];
      const createPayload = createReq.postDataJSON() as Record<string, unknown>;
      const createBody = await createResp.json() as {
        ok: boolean;
        value?: { orderRef: string; paymentHandoff?: { kind: string; clientSecret: string; attemptRef?: string } };
      };
      assert.equal(createBody.ok, true, JSON.stringify(createBody));
      const orderId = createBody.value!.orderRef;
      const clientSecret = createBody.value!.paymentHandoff?.clientSecret;
      const attemptRef = createBody.value!.paymentHandoff?.attemptRef;
      assert.ok(idempotencyKey, 'expected Idempotency-Key header on checkout.create');
      assert.ok(clientSecret && clientSecret.includes('_secret_'), 'expected transient clientSecret handoff');
      assert.ok(attemptRef, 'expected attemptRef in paymentHandoff');

      // Replaying checkout.create with the same Idempotency-Key returns the identical live handoff with zero duplicate provider intents.
      const intentCountBeforeReplay = createdIntents.length;
      const replayResp = await page.request.post(`${usBaseUrl}/api/actions/checkout.create`, {
        headers: { Origin: usBaseUrl, 'X-Starter-Request': '1', 'Idempotency-Key': idempotencyKey },
        data: createPayload,
      });
      assert.equal(replayResp.status(), 200, await replayResp.text());
      const replayBody = await replayResp.json() as {
        ok: boolean;
        value?: { orderRef: string; paymentHandoff?: { kind: string; clientSecret: string; attemptRef?: string } };
      };
      assert.equal(replayBody.ok, true, JSON.stringify(replayBody));
      assert.equal(replayBody.value?.orderRef, orderId);
      assert.deepEqual(replayBody.value?.paymentHandoff, {
        kind: 'client-confirmed',
        clientSecret,
        attemptRef,
      });
      assert.equal(createdIntents.length, intentCountBeforeReplay, 'checkout.create replay must not create a duplicate provider intent');

      // Resuming the pending card order via checkout.continuation also recovers the live handoff without creating a new intent.
      const resumeResp = await page.request.post(`${usBaseUrl}/api/actions/checkout.continuation`, {
        headers: { Origin: usBaseUrl, 'X-Starter-Request': '1', 'Idempotency-Key': idempotencyKey },
        data: { locale, action: 'resume' },
      });
      assert.equal(resumeResp.status(), 200, await resumeResp.text());
      const resumeBody = await resumeResp.json() as {
        ok: boolean;
        value?: { orderRef: string; paymentHandoff?: { kind: string; clientSecret: string; attemptRef?: string } };
      };
      assert.equal(resumeBody.ok, true, JSON.stringify(resumeBody));
      assert.equal(resumeBody.value?.orderRef, orderId);
      assert.deepEqual(resumeBody.value?.paymentHandoff, {
        kind: 'client-confirmed',
        clientSecret,
        attemptRef,
      });
      assert.equal(createdIntents.length, intentCountBeforeReplay, 'checkout.continuation resume must not create a duplicate provider intent');

      // Payment Element must mount card-only (no Apple Pay / Google Pay wallets).
      await expect(page.locator('[data-stub-card-element="mounted"]')).toBeVisible();
      const cardTotal = page.locator('[data-card-payment-element] [data-card-payment-total]');
      await expect(cardTotal).toContainText('USD');
      await expect(cardTotal).toContainText((quote.totalMinor / 100).toFixed(2));
      await expect(page.locator('.summary')).toBeHidden();

      if (subdivision === 'CA') {
        const reprice = (delta: number) => ownerPool!.query(`UPDATE public.price_entries p
          SET unit_price_minor = p.unit_price_minor + $2
          FROM public.price_lists l, public.catalog_skus sku
          WHERE p.price_list_id = l.id AND l.region_code = 'US' AND l.status = 'active'
            AND p.variant_id = sku.id AND p.mode = 'one_time' AND sku.sku = $1`, [firstProduct.sku, delta]);
        assert.equal((await reprice(-137)).rowCount, 1);
        let repriced;
        try {
          const blockTabWrites = 'checkout-browser-test:block-tab-writes';
          await page.evaluate(key => sessionStorage.setItem(key, '1'), blockTabWrites);
          await page.addInitScript(key => {
            if (sessionStorage.getItem(key) !== '1') return;
            sessionStorage.removeItem(key);
            const setItem = Storage.prototype.setItem;
            Storage.prototype.setItem = function (this: Storage, name, value) {
              if (this === sessionStorage) throw new Error('read-only tab storage');
              setItem.call(this, name, value);
            };
          }, blockTabWrites);
          await page.reload();
          await expect(page.locator('[data-storage-notice]')).toBeVisible();
          await page.evaluate(() => sessionStorage.clear());
          await fillBuyer(page, 'customer@example.test');
          const refresh = page.waitForResponse(response => response.url().endsWith('/api/actions/offer.validate')
            && response.request().postDataJSON().subdivisionCode === 'CA');
          await page.locator('input[name="subdivisionCode"]').fill('CA');
          await page.locator('input[name="subdivisionCode"]').press('Tab');
          repriced = await (await refresh).json();
        } finally {
          assert.equal((await reprice(137)).rowCount, 1);
        }
        assert.equal(repriced.ok, true);
        assert.notEqual(repriced.value.totalMinor, quote.totalMinor);
        await expect(page.locator('.summary')).toContainText(formatUsd(repriced.value.totalMinor));
        const continuationPath = '**/api/actions/checkout.continuation';
        await page.route(continuationPath, async route => {
          const answer = await route.fetch();
          const body = await answer.json();
          delete body.value.total;
          await route.fulfill({ response: answer, json: body });
        });
        await page.locator('[data-openlup-action="continue_payment"]').click();
        await expect(page.getByText('starter_card_total_unverified')).toBeVisible();
        await expect(page.locator('[data-payment-element-confirm]')).toHaveCount(0);
        await page.unroute(continuationPath);
        const resumed = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.continuation'));
        await page.locator('[data-openlup-action="continue_payment"]').click();
        const resumedResponse = await resumed;
        expect(resumedResponse.request().headers()['idempotency-key']).toBe(idempotencyKey);
        const recovered = await resumedResponse.json();
        assert.equal(recovered.value.orderRef, orderId);
        assert.equal(recovered.value.paymentHandoff.attemptRef, attemptRef);
        assert.equal(createdIntents.length, intentCountBeforeReplay);
        await expect(cardTotal).toContainText((quote.totalMinor / 100).toFixed(2));
        await expect(page.locator('.summary')).toBeHidden();
      }
      const cardOptions = await page.locator('[data-stub-card-element="mounted"]').getAttribute('data-card-options');
      assert.deepEqual(JSON.parse(cardOptions ?? 'null'), {
        paymentMethodOrder: ['card'],
        wallets: { applePay: 'never', googlePay: 'never' },
      });

      // Transient clientSecret must NEVER leak into sessionStorage or .action-result DOM.
      const leakedInBrowser = await page.evaluate((secret) => {
        const domText = document.body.innerText;
        let storageDump = '';
        for (let i = 0; i < sessionStorage.length; i += 1) {
          const k = sessionStorage.key(i)!;
          storageDump += sessionStorage.getItem(k) ?? '';
        }
        return domText.includes(secret) || storageDump.includes(secret);
      }, clientSecret);
      assert.equal(leakedInBrowser, false, 'transient clientSecret must not be persisted or rendered');

      // Confirm card payment in browser -> enters awaiting_authority (never claims paid before webhook!).
      await page.locator('[data-payment-element-confirm]').click();
      await expect(page.locator('[data-openlup-state="awaiting_authority"]')).toBeVisible();

      return { orderId, clientSecret, taxMinor: quote.taxMinor, totalMinor: quote.totalMinor };
    }

    // === ORDER 1: Full refund + duplicate webhook replays ===
    const order1 = await placeAndConfirmCardOrder('CA', 725);
    const intent1 = createdIntents.at(-1)!;
    assert.deepEqual(intent1.paymentMethodTypes, ['card']);
    assert.equal(intent1.captureMethod, 'automatic');

    // Verify DB state before webhook: pending_payment, non-sandbox channel_key, tax_transactions = 'pending', NO clientSecret in DB!
    const { rows: [dbOrder1] } = await ownerPool.query<{ status: string; tax_minor: number; tax_calculation_id: string | null }>(
      'SELECT status, tax_minor, tax_calculation_id FROM public.commerce_orders WHERE id = $1::uuid',
      [order1.orderId],
    );
    assert.equal(dbOrder1?.status, 'pending_payment');
    assert.equal(dbOrder1?.tax_minor, order1.taxMinor);
    assert.ok(dbOrder1?.tax_calculation_id);

    const { rows: [dbIntent1] } = await ownerPool.query<{ id: string; channel_key: string }>(
      'SELECT id, channel_key FROM public.commerce_settlement_intents WHERE order_id = $1::uuid',
      [order1.orderId],
    );
    assert.ok(dbIntent1);
    assert.equal(dbIntent1.channel_key, PROVIDER_KIND);

    const { rows: [dbTax1Before] } = await ownerPool.query<{ status: string; tax_calculation_id: string }>(
      'SELECT status, tax_calculation_id FROM public.tax_transactions WHERE order_id = $1::uuid',
      [order1.orderId],
    );
    assert.equal(dbTax1Before?.status, 'pending');
    assert.equal(dbTax1Before?.tax_calculation_id, dbOrder1.tax_calculation_id);

    const { rows: attemptPayloads } = await ownerPool.query<{ req: string; res: string }>(
      'SELECT request_payload::text AS req, response_payload::text AS res FROM public.payment_provider_attempts WHERE settlement_intent_id = $1::uuid',
      [dbIntent1.id],
    );
    assert.equal(attemptPayloads.length, 1);
    assert.equal(attemptPayloads[0]!.req.includes(order1.clientSecret), false);
    assert.equal(attemptPayloads[0]!.res.includes(order1.clientSecret), false);

    // Bad signature to /api/webhooks/card_gateway fails closed with 400 and leaves order unpaid!
    const succeededPayload1 = JSON.stringify({
      id: `evt_paid_${randomUUID()}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: intent1.providerPaymentRef,
      intentRef: dbIntent1.id,
      amountMinor: order1.totalMinor,
      currency: 'USD',
    });
    const badWebhookResp = await fetch(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-card-gateway-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` },
      body: succeededPayload1,
    });
    assert.equal(badWebhookResp.status, 400);

    // Deliver signed POST /api/webhooks/card_gateway to a brand-new empty tax lifecycle bridge (cross-process durability)!
    const commitTaxLifecycle = createUsTaxLifecycleBridge({ config: usConfig, ratesBps: { NY: 888, CA: 725 } });
    const commitPort = await loopbackPort();
    const commitBaseUrl = `http://127.0.0.1:${commitPort}`;
    const commitBindings = await composeNativeBindings(runtimeUrl.href, createOriginPolicy(usConfig, commitPort), usConfig, keyring, pubPass, {
      captureDirectory: join(stateDir, 'captured-messages'),
      taxLifecycle: commitTaxLifecycle,
      paymentAdapter,
      paymentRailMode: 'test',
      paymentElement: { modulePath: offlineCardModule, csp: paymentCsp },
    });
    const commitServer = createApplication(commitBindings, usConfig, commitPort);
    commitServer.listen(commitPort, '127.0.0.1');
    await once(commitServer, 'listening');
    const paidWebhookHeaders1 = { 'Content-Type': 'application/json', ...createSignedWebhookHeaders(succeededPayload1) };
    try {
      const paidResp1 = await fetch(`${commitBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
        method: 'POST',
        headers: paidWebhookHeaders1,
        body: succeededPayload1,
      });
      assert.equal(paidResp1.status, 200, await paidResp1.text());

      // Real browser polls checkout.read and transitions from awaiting_authority -> paid!
      await expect(page.locator('[data-openlup-state="paid"]')).toBeVisible();

      const { rows: [dbOrder1Paid] } = await ownerPool.query<{ status: string }>(
        'SELECT status FROM public.commerce_orders WHERE id = $1::uuid',
        [order1.orderId],
      );
      assert.equal(dbOrder1Paid?.status, 'paid');

      const { rows: [dbTax1Committed] } = await ownerPool.query<{
        status: string; provider_transaction_ref: string | null; committed_at: string | null;
      }>(
        'SELECT status, provider_transaction_ref, committed_at FROM public.tax_transactions WHERE order_id = $1::uuid',
        [order1.orderId],
      );
      assert.equal(dbTax1Committed?.status, 'committed');
      assert.ok(dbTax1Committed?.provider_transaction_ref?.startsWith('tax_sale_'));
      assert.ok(dbTax1Committed?.committed_at);
      assert.equal(commitTaxLifecycle.stats().commits, 1);
      assert.equal(taxLifecycle.stats().commits, 0);

      // Duplicate webhook replay of payment.succeeded stays 200 and NEVER calls taxAdapter.commit a second time!
      const paidReplay1 = await fetch(`${commitBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
        method: 'POST',
        headers: paidWebhookHeaders1,
        body: succeededPayload1,
      });
      assert.equal(paidReplay1.status, 200);
      assert.equal(commitTaxLifecycle.stats().commits, 1);
    } finally {
      commitServer.close();
      commitServer.closeIdleConnections();
      await commitBindings.close();
    }

    // Full refund webhook delivered to a second brand-new empty tax lifecycle bridge reverses tax transaction EXACTLY ONCE!
    const fullRefundPayload1 = JSON.stringify({
      id: `evt_refund_full_${randomUUID()}`,
      type: 'payment.refunded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: intent1.providerPaymentRef,
      intentRef: dbIntent1.id,
      amountMinor: order1.totalMinor,
      refundedMinor: order1.totalMinor,
      currency: 'USD',
      chargeId: `ch_full_${randomUUID().slice(0, 8)}`,
    });
    const fullRefundHeaders1 = { 'Content-Type': 'application/json', ...createSignedWebhookHeaders(fullRefundPayload1) };
    const refundTaxLifecycle = createUsTaxLifecycleBridge({ config: usConfig, ratesBps: { NY: 888, CA: 725 } });
    const refundPort = await loopbackPort();
    const refundBaseUrl = `http://127.0.0.1:${refundPort}`;
    const refundBindings = await composeNativeBindings(runtimeUrl.href, createOriginPolicy(usConfig, refundPort), usConfig, keyring, pubPass, {
      captureDirectory: join(stateDir, 'captured-messages'),
      taxLifecycle: refundTaxLifecycle,
      paymentAdapter,
      paymentRailMode: 'test',
      paymentElement: { modulePath: offlineCardModule, csp: paymentCsp },
    });
    const refundServer = createApplication(refundBindings, usConfig, refundPort);
    refundServer.listen(refundPort, '127.0.0.1');
    await once(refundServer, 'listening');
    try {
      const fullRefundResp1 = await fetch(`${refundBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
        method: 'POST',
        headers: fullRefundHeaders1,
        body: fullRefundPayload1,
      });
      assert.equal(fullRefundResp1.status, 200, await fullRefundResp1.text());

      const { rows: [dbOrder1Refunded] } = await ownerPool.query<{ status: string }>(
        'SELECT status FROM public.commerce_orders WHERE id = $1::uuid',
        [order1.orderId],
      );
      assert.equal(dbOrder1Refunded?.status, 'refunded');

      const { rows: [dbTax1Reversed] } = await ownerPool.query<{
        status: string; provider_reversal_ref: string | null; reversed_at: string | null;
      }>(
        'SELECT status, provider_reversal_ref, reversed_at FROM public.tax_transactions WHERE order_id = $1::uuid',
        [order1.orderId],
      );
      assert.equal(dbTax1Reversed?.status, 'reversed');
      assert.ok(dbTax1Reversed?.provider_reversal_ref?.startsWith('tax_rev_'));
      assert.ok(dbTax1Reversed?.reversed_at);
      assert.equal(refundTaxLifecycle.stats().reversals, 1);
      assert.equal(taxLifecycle.stats().reversals, 0);

      // Duplicate replay of full refund webhook stays 200 and NEVER calls taxAdapter.reverse a second time!
      const fullRefundReplay1 = await fetch(`${refundBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
        method: 'POST',
        headers: fullRefundHeaders1,
        body: fullRefundPayload1,
      });
      assert.equal(fullRefundReplay1.status, 200);
      assert.equal(refundTaxLifecycle.stats().reversals, 1);
    } finally {
      refundServer.close();
      refundServer.closeIdleConnections();
      await refundBindings.close();
    }

    // === ORDER 2: Partial refund is a strict NO-OP for tax reversal ===
    await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
    const order2 = await placeAndConfirmCardOrder('NY', 888);
    assert.ok(order2.taxMinor > order1.taxMinor, 'NY 8.88% tax must exceed CA 7.25% tax');
    const intent2 = createdIntents.at(-1)!;

    const { rows: [dbIntent2] } = await ownerPool.query<{ id: string }>(
      'SELECT id FROM public.commerce_settlement_intents WHERE order_id = $1::uuid',
      [order2.orderId],
    );
    assert.ok(dbIntent2);

    const succeededPayload2 = JSON.stringify({
      id: `evt_paid_2_${randomUUID()}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: intent2.providerPaymentRef,
      intentRef: dbIntent2.id,
      amountMinor: order2.totalMinor,
      currency: 'USD',
    });
    const paidResp2 = await fetch(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...createSignedWebhookHeaders(succeededPayload2) },
      body: succeededPayload2,
    });
    assert.equal(paidResp2.status, 200);
    await expect(page.locator('[data-openlup-state="paid"]')).toBeVisible();
    assert.equal(taxLifecycle.stats().commits, 1);

    // Deliver PARTIAL refund ($5.00 < total) -> tax_transactions MUST stay 'committed', zero reverse calls!
    const partialRefundPayload2 = JSON.stringify({
      id: `evt_refund_partial_${randomUUID()}`,
      type: 'payment.refunded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: intent2.providerPaymentRef,
      intentRef: dbIntent2.id,
      amountMinor: order2.totalMinor,
      refundedMinor: Math.min(500, order2.totalMinor - 1),
      currency: 'USD',
      chargeId: `ch_partial_${randomUUID().slice(0, 8)}`,
    });
    const partialResp2 = await fetch(`${usBaseUrl}/api/webhooks/${PROVIDER_KIND}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...createSignedWebhookHeaders(partialRefundPayload2) },
      body: partialRefundPayload2,
    });
    assert.equal(partialResp2.status, 200, await partialResp2.text());

    const { rows: [dbTax2AfterPartial] } = await ownerPool.query<{
      status: string; provider_reversal_ref: string | null;
    }>(
      'SELECT status, provider_reversal_ref FROM public.tax_transactions WHERE order_id = $1::uuid',
      [order2.orderId],
    );
    assert.equal(dbTax2AfterPartial?.status, 'committed');
    assert.equal(dbTax2AfterPartial?.provider_reversal_ref, null);
    assert.equal(taxLifecycle.stats().reversals, 0);
  } finally {
    try {
      if (server) {
        server.close();
        server.closeIdleConnections();
      }
      await Promise.all([
        bindings?.close(),
        ownerPool?.end(),
      ]);
      if (databaseCreated) {
        await admin.query(`DROP DATABASE ${database}`);
      }
    } finally {
      try {
        await admin.end();
      } finally {
        if (stateDir) await rm(stateDir, { recursive: true, force: true });
      }
    }
  }
});
