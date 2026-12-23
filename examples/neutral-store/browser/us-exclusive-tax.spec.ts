import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { createPostgresDataGateway, createPostgresRoleFreeTransactionLane, type PgQueryExecutor } from '@openlup/platform/data';
import { createPostgresInvoiceStore } from '@openlup/platform/invoicing';
import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import { createCatalogPriceSetupHandlerV2, createPostgresCatalogPriceSetupV2Store } from '@openlup/platform/pricing';
import { readClientUnit } from '../client-unit.mjs';
import { clientBuildHeader } from '../host/client-builds.ts';
import { createApplication } from '../host/server.ts';
import { composeNativeBindings, createStarterPersonalDataRegistry } from '../host/native-composition.ts';
import { createOriginPolicy } from '../host/origin-policy.ts';
import { createPaidMailHost } from '../host/paid-mail.ts';
import type { CaptureValue } from '../host/private-capture.ts';
import { createUsTaxLifecycleBridge, executeUsExclusiveQuote } from '../host/us-exclusive-tax.ts';
import { readStarterCatalogueRules } from '../host/editor-catalogue.ts';
import { applyDemoSeed, demonstrationMarker, provisionDemonstrationPublicationPassword } from '../installation/install.ts';
import { configurations } from '../owned/store.config.ts';
import { requireCommerceStep } from './storefront-proof-kit.ts';
import { productPath, routes } from '../shared/routes.ts';
import type { StoreConfig } from '../shared/config.ts';
import { fillBuyer } from './buyer.ts';

type Fixture = { id: string; baseURL: string; runtimeUrl: string; ownerUrl: string; state: string };

const PROP65_NOTICE = 'WARNING: This product can expose you to chemicals known to the State of California to cause cancer and birth defects or other reproductive harm. For more information go to www.P65Warnings.ca.gov.';

function buildUsStoreConfig(baseConfig: StoreConfig): StoreConfig {
  const base = structuredClone(baseConfig);
  const usId = `${base.id}-us`;
  const prefixOfferSkus = <T extends { bySku: Record<string, unknown> }>(offer: T): T => ({
    ...offer,
    bySku: Object.fromEntries(Object.entries(offer.bySku).map(([sku, rules]) => [`US-${sku}`, rules])),
  });
  return {
    ...base,
    id: usId,
    market: { ...base.market, country: 'US', currency: 'USD', timezone: 'America/New_York' },
    offer: {
      ...base.offer,
      minUnits: 1,
      maxUnits: Math.max(base.offer.maxUnits, 10),
      shippingMinor: 500,
      freeShippingFromMinor: 10_000,
      products: base.offer.products.map((product, index) => ({
        ...product,
        slug: `us-${product.slug}`,
        sku: `US-${product.sku}`,
        unitPrice: { amountMinor: index === 0 ? 4100 : product.unitPrice.amountMinor, currency: 'USD' },
        ...(index === 0 ? { prop65Warning: PROP65_NOTICE } : {}),
      })),
    },
    subscriptionOffers: {
      ...base.subscriptionOffers,
      classic: prefixOfferSkus(base.subscriptionOffers.classic),
      sized: prefixOfferSkus(base.subscriptionOffers.sized),
    },
    subscriptionEditing: {
      ...base.subscriptionEditing,
      sized: {
        ...base.subscriptionEditing.sized,
        offer: prefixOfferSkus(base.subscriptionEditing.sized.offer),
      },
      catalogue: base.subscriptionEditing.catalogue.map((product, index) => ({
        ...product,
        groupKey: `us-${product.groupKey}`,
        slug: `us-${product.slug}`,
        sku: `US-${product.sku}`,
        unitPrice: { amountMinor: index === 0 ? 4100 : product.unitPrice.amountMinor, currency: 'USD' },
      })),
    },
    purchase: {
      ...base.purchase,
      stock: {
        ...base.purchase.stock,
        syncRunId: `${base.purchase.stock.syncRunId}-us`,
        quantities: Object.fromEntries(
          Object.entries(base.purchase.stock.quantities).map(([sku, qty]) => [`US-${sku}`, qty]),
        ),
      },
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'US destination sales tax' },
      taxBasis: 'tax_exclusive',
      taxExclusive: {
        installationRef: `starter-demo:${usId}`,
        accountRef: 'acct_test_us_e2e',
        mode: 'test',
        channelKey: 'sandbox',
        providerKey: 'sandbox',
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

async function loopbackPort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(done => probe.close(() => done()));
  return port;
}

test.use({ storageState: { cookies: [], origins: [] } });

const owned = Boolean(readClientUnit());
test((owned ? 'owned client: ' : '') + 'US tax-exclusive M2-A1 journey: pricing V2, destination_v2, Quote V2 dynamic NY/CA tax, Prop 65 (PDP/checkout/paid-mail), and sales tax draft line', async ({ page, baseURL }, info) => {
  const firstConfigId = Object.keys(configurations)[0]!;
  test.skip(info.project.name !== firstConfigId, 'Run the US exclusive-tax E2E once on a disposable clone of catalogue_browser_template');
  test.setTimeout(90_000);

  const baseConfig = configurations[firstConfigId]!;
  const usConfig = buildUsStoreConfig(baseConfig);
  const locale = usConfig.market.defaultLocale;
  const firstProduct = usConfig.offer.products[0]!;
  const taxLabel = { pl: 'Podatek', en: 'Sales tax' }[locale];
  const formatUsd = (minor: number) => formatCurrencyMinor(minor, { currency: 'USD', locale });

  const entries = JSON.parse(readFileSync('.context/care-browser/fixtures.json', 'utf8')) as Fixture[];
  const selected = entries.find(row => row.id === info.project.name && row.baseURL === baseURL);
  assert.ok(selected && selected.ownerUrl && selected.runtimeUrl && selected.state);

  const database = 'us_exclusive_' + randomUUID().replaceAll('-', '');
  const owner = new URL(selected.ownerUrl);
  const runtime = new URL(selected.runtimeUrl);
  owner.pathname = '/' + database;
  runtime.pathname = '/' + database;
  const installRole = decodeURIComponent(owner.username);
  const runtimeRole = decodeURIComponent(runtime.username);

  const admin = new pg.Client({ connectionString: selected.ownerUrl });
  let databaseCreated = false;
  let ownerPool: pg.Pool | undefined;
  let runtimePool: pg.Pool | undefined;
  let stateDir: string | undefined;
  let bindings: Awaited<ReturnType<typeof composeNativeBindings>> | undefined;
  let server: ReturnType<typeof createApplication> | undefined;

  try {
    await admin.connect();
    const { rows: [target] } = await admin.query(
      "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()",
    );
    assert.equal(target?.marker, demonstrationMarker);
    await admin.query(`CREATE DATABASE ${database} TEMPLATE catalogue_browser_template`);
    databaseCreated = true;
    await admin.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`);

    stateDir = await mkdtemp(join(selected.state, 'us-exclusive-'));
    ownerPool = new pg.Pool({ connectionString: owner.href });
    const catalogueRules = readStarterCatalogueRules();
    const seedInstall = {
      connection: ownerPool,
      installRole,
      runtimeRole,
      catalogueBuildDirectory: join(stateDir, 'catalogue-builds'),
      ...(catalogueRules ? { catalogueRules } : {}),
      close: async () => {},
    };
    // Initial seed + idempotent re-run proves money limits V2 & NY/CA tax coverage seeds are idempotent.
    await applyDemoSeed(usConfig, seedInstall);
    await applyDemoSeed(usConfig, seedInstall);

    // Verify catalogPriceSetup V2 works against the real tax_exclusive price list with net pricing + replay.
    const adminActorId = randomUUID();
    await ownerPool.query(
      "INSERT INTO public.platform_human_principals (principal_id, email) VALUES ($1, 'us-v2-admin@example.invalid')",
      [adminActorId],
    );
    await ownerPool.query(
      `INSERT INTO public.platform_human_memberships (principal_id, role, membership_state, membership_provenance, membership_accepted_at)
       VALUES ($1, 'admin', 'active', 'legacy', clock_timestamp())`,
      [adminActorId],
    );
    await ownerPool.query(
      `INSERT INTO public.platform_job_controls(job_name, active_driver, enabled, last_status, last_success_at, metadata)
       VALUES ('platform-watchdog', 'worker', true, 'success', clock_timestamp(), $1),
              ('promotion-claim-sweep', 'worker', true, 'success', clock_timestamp(), '{}')
       ON CONFLICT(job_name) DO UPDATE SET enabled = excluded.enabled, last_status = excluded.last_status,
         last_success_at = excluded.last_success_at, metadata = excluded.metadata`,
      [{ promotionReady: true }],
    );
    const { rows: [priceRow] } = await ownerPool.query<{
      variant_id: string; price_list_id: string; entry_id: string; unit_price_minor: number;
    }>(
      `SELECT pe.variant_id, pe.price_list_id, pe.id AS entry_id, pe.unit_price_minor
       FROM public.price_entries pe
       JOIN public.catalog_skus s ON s.id = pe.variant_id
       JOIN public.price_lists pl ON pl.id = pe.price_list_id
       WHERE s.sku = $1 AND pe.mode = 'one_time' AND pe.active AND pl.amount_basis = 'tax_exclusive'
       LIMIT 1`,
      [firstProduct.sku],
    );
    assert.ok(priceRow);
    await ownerPool.query(
      "UPDATE public.price_entries SET active = false, valid_to = statement_timestamp() WHERE price_list_id = $1 AND mode = 'subscription' AND active",
      [priceRow.price_list_id],
    );

    runtimePool = new pg.Pool({ connectionString: runtime.href });
    const v2Command = {
      schemaVersion: 2 as const,
      commandKey: `us-v2-net-${randomUUID()}`,
      variantId: priceRow.variant_id,
      priceListId: priceRow.price_list_id,
      mode: 'one_time' as const,
      minQty: 1 as const,
      amountKind: 'net' as const,
      expectedListAmountBasis: 'tax_exclusive' as const,
      unitPriceMinor: 3900,
      expected: {
        entryId: priceRow.entry_id,
        unitPriceMinor: Number(priceRow.unit_price_minor),
        amountKind: 'net' as const,
      },
    };
    const gateway = createPostgresDataGateway({ connectionString: runtime.href }, { poolFactory: () => runtimePool! });
    const runV2Apply = () => gateway.asActor({ role: 'authenticated', sub: adminActorId }, async db => {
      const handler = createCatalogPriceSetupHandlerV2({
        store: createPostgresCatalogPriceSetupV2Store(db as Parameters<typeof createPostgresCatalogPriceSetupV2Store>[0]),
        authorizeOperator: async () => ({ actorId: adminActorId }),
      });
      return handler.apply(v2Command, {});
    });
    const appliedV2 = await runV2Apply();
    assert.equal(appliedV2.outcome, 'committed', JSON.stringify(appliedV2));
    assert.equal(appliedV2.receipt.amountBasis, 'tax_exclusive');
    assert.equal(appliedV2.receipt.current.amountKind, 'net');
    const replayedV2 = await runV2Apply();
    assert.equal(replayedV2.outcome, 'replayed');

    // Two independent adapter bridges, same sealed evaluation, before any order exists.
    const pool = runtimePool;
    const instant = new Date();
    const atTime = instant.toISOString();
    let calls = 0;
    async function replayFreeShipping() {
      const bridge = createUsTaxLifecycleBridge({ config: usConfig, now: () => instant });
      const lane = createPostgresRoleFreeTransactionLane<PgQueryExecutor>({ connectionString: runtime.href }, { pool });
      try {
        return await executeUsExclusiveQuote({
          bindings: { pool, lane, privacyRegistry: createStarterPersonalDataRegistry(),
            linkCalculationId: bridge.linkCalculationId, getPostingSnapshot: bridge.getPostingSnapshot,
            taxAdapter: { ...bridge.taxAdapter, async quote(request) {
              calls++;
              return bridge.taxAdapter.quote(request);
            } },
          },
          db: pool, config: usConfig, products: usConfig.offer.products,
          cart: { schemaVersion: 1, configuration: usConfig.id, mode: 'one_time', cadenceDays: null,
            lines: [{ sku: firstProduct.sku, quantity: 3 }] },
          payload: { line1: '350 Fifth Ave', city: 'New York', subdivisionCode: 'NY', postalCode: '10001' }, actor: { customerRef: null }, requestIdentity: 'a'.repeat(64), atTime,
        });
      } finally {
        await lane.close();
      }
    }
    const original = await replayFreeShipping();
    assert.equal(calls, 1);
    assert.ok(original.quote.context.taxPostingSnapshot);
    assert.equal(original.quote.shippingGross?.amountMinor ?? 0, 0);
    const replay = await replayFreeShipping();
    assert.equal(calls, 1);
    assert.equal(replay.quote.context.taxCalculationId, original.quote.context.taxCalculationId);
    assert.deepEqual(replay.quote.context.taxPostingSnapshot, original.quote.context.taxPostingSnapshot);

    // Reuse the fixture's publication password so the shared cluster role password stays intact.
    const existingPubPassFile = join(selected.state, 'publication-password');
    const pubPassFile = existsSync(existingPubPassFile)
      ? existingPubPassFile
      : join(stateDir, 'publication-password');
    if (!existsSync(pubPassFile)) {
      await provisionDemonstrationPublicationPassword(ownerPool, pubPassFile);
    }
    const pubPass = readFileSync(pubPassFile, 'utf8').trim();
    const keyring = { current: randomBytes(32).toString('base64url') };
    await writeFile(join(stateDir, 'quote-key.json'), JSON.stringify(keyring), { mode: 0o600 });

    const port = await loopbackPort();
    const usBaseUrl = `http://127.0.0.1:${port}`;
    const originPolicy = createOriginPolicy(usConfig, port);
    const taxAdapter = createUsTaxLifecycleBridge({ config: usConfig }).taxAdapter;

    bindings = await composeNativeBindings(runtime.href, originPolicy, usConfig, keyring, pubPass, {
      taxAdapter,
      captureDirectory: join(stateDir, 'captured-messages'),
    });
    assert.deepEqual(bindings.personalData?.missingContributors, []);

    server = createApplication(bindings, usConfig, port);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');

    // 1) PDP: verify Prop 65 warning and net base price, then add to cart.
    const served = await page.goto(`${usBaseUrl}${productPath(firstProduct.slug, locale)}`);
    expect(served?.headers()[clientBuildHeader]).toMatch(owned ? /^owned:sha256:/u : /^managed:sha256:/u);
    await expect(page.locator('[data-prop65="true"]')).toContainText('P65Warnings.ca.gov');
    await expect(page.locator('.price')).toContainText(formatUsd(3900));
    await page.locator('.product-detail button').click();

    // The estimate cannot create an order. It must let the buyer reach the address form.
    await page.setViewportSize({ width: 640, height: 800 });
    await page.goto(usBaseUrl + routes.builder.pl);
    await page.evaluate(() => { document.documentElement.style.zoom = '200%'; });
    await expect(page.locator('[data-tax-pending-address]')).toContainText('po podaniu adresu');
    await expect(page.locator('[data-openlup-action="proceed_to_checkout"]')).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(usBaseUrl + routes.builder[locale]);
    const estimate = page.locator('[data-tax-pending-address]');
    await expect(estimate).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expect(page.locator('.summary')).toContainText(formatUsd(4400));
    await expect(page.locator('[data-openlup-action="refresh_quote"]')).toHaveCount(0);
    const proceed = page.locator('[data-openlup-action="proceed_to_checkout"]');
    await expect(proceed).toBeEnabled();
    await proceed.focus();
    await expect(proceed).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(usBaseUrl + routes.checkout[locale]);

    // 2) Checkout: verify subdivisionCode field, NY sales tax quote, and Prop 65 notice.
    if (owned) {
      await expect(page.locator('input[name="email"]')).toBeFocused();
      await expect(page.locator('[data-openlup-action="place_order"]')).toBeDisabled();
      await expect(page.locator('input[name="termsAccepted"]')).toBeHidden();
      for (const [name, value] of Object.entries({ email: 'ny@example.test', firstName: 'Example', lastName: 'Buyer',
        phone: '+12125550199', line1: '350 Fifth Ave', city: 'New York', subdivisionCode: 'NY', postalCode: '10001' })) {
        await page.locator(`input[name="${name}"]`).fill(value);
      }
      await page.keyboard.press('Tab');
    } else await fillBuyer(page, 'ny@example.test');
    const subdivisionInput = page.locator('input[name="subdivisionCode"]');
    await expect(subdivisionInput).toBeVisible();
    await expect(subdivisionInput).toHaveValue('NY');
    // Subtotal $39.00 + Shipping $5.00 = $44.00; NY 8.88% tax = 346 + 44 = 390 -> Total 4790
    await expect(page.locator('.summary')).toContainText(owned ? 'Tax' : taxLabel);
    await expect(page.locator('.summary')).toContainText(formatUsd(390));
    await expect(page.locator('.summary')).toContainText(formatUsd(4790));
    await expect(page.locator('.summary [data-prop65="true"]')).toContainText('P65Warnings.ca.gov');

    // 3) Switch destination state from NY -> CA and verify dynamic Quote V2 recalculation.
    const caQuotePromise = page.waitForResponse(res => res.url().endsWith('/api/actions/offer.validate')
      && res.request().postDataJSON().subdivisionCode === 'CA');
    await subdivisionInput.fill('CA');
    await subdivisionInput.press('Tab');
    requireCommerceStep('us-ca-after-address', 'offer.validate', await (await caQuotePromise).json());
    // CA 7.25% tax = 283 + 36 = 319 -> Total 4719
    await expect(page.locator('.summary')).toContainText(formatUsd(319));
    await expect(page.locator('.summary')).toContainText(formatUsd(4719));

    // 4) Accept terms and place order; verify commerce_orders persists tax_minor + tax_calculation_id.
    await page.locator('input[name="termsAccepted"]').check();
    await expect(page.locator('input[name="termsAccepted"]')).toBeChecked();
    const createResponsePromise = page.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
    await page.locator('button[type="submit"]').click();
    const createResponse = await createResponsePromise;
    const createBody = await createResponse.json() as { ok: boolean; value?: { orderRef: string; token?: string } };
    requireCommerceStep('us-ca-after-address', 'checkout.create', createBody);
    const orderId = createBody.value!.orderRef;

    const { rows: [orderRow] } = await ownerPool.query<{
      currency_code: string; total_amount_minor: string; tax_minor: number; tax_calculation_id: string | null;
    }>(
      'SELECT currency_code, total_amount_minor, tax_minor, tax_calculation_id FROM public.commerce_orders WHERE id = $1::uuid',
      [orderId],
    );
    assert.ok(orderRow);
    assert.equal(orderRow.currency_code, 'USD');
    assert.equal(Number(orderRow.total_amount_minor), 4719);
    assert.equal(orderRow.tax_minor, 319);
    assert.ok(orderRow.tax_calculation_id);
    const { rows: [calcRow] } = await ownerPool.query(
      'SELECT calculation_id FROM public.tax_calculations WHERE calculation_id = $1::uuid',
      [orderRow.tax_calculation_id],
    );
    assert.equal(calcRow?.calculation_id, orderRow.tax_calculation_id);

    // 5) Settle order in sandbox via browser completion page.
    await page.locator(`main a[href="${routes.completion[locale]}"]`).first().click();
    const simulatePaidBtn = page.locator('[data-starter-sandbox-outcome="captured"]');
    await expect(simulatePaidBtn).toBeVisible();
    await simulatePaidBtn.click();
    await expect(page.locator('[data-openlup-state="paid"]')).toBeVisible();

    // 6) Paid-order email: verify tax_minor + Prop 65 notice are rendered.
    const capturedMail = new Map<string, CaptureValue>();
    const mailHost = createPaidMailHost({
      executor: runtimePool,
      config: usConfig,
      capture: {
        async read(key) { return capturedMail.get(key) ?? null; },
        async writeOnce(key, value) { if (!capturedMail.has(key)) capturedMail.set(key, value); },
      },
    });
    await mailHost.run();
    const paidMail = [...capturedMail.values()].find(entry => (entry as { kind?: string }).kind === 'order_paid') as { body: string } | undefined;
    assert.ok(paidMail, 'expected paid-order email artifact');
    assert.ok(paidMail.body.includes(`${taxLabel}: ${formatUsd(319)}`), `expected tax line in:\n${paidMail.body}`);
    assert.match(paidMail.body, /P65Warnings\.ca\.gov/);

    // 7) LOCAL_DOCUMENT_SQL: verify balanced draft document with 'sales tax' position.
    const invoiceStore = createPostgresInvoiceStore(runtimePool);
    const localDoc = await invoiceStore.requestLocalDocument({
      requestKey: `us-tax-draft-${orderId}`,
      orderId,
      providerRef: 'sandbox-local',
    });
    assert.equal(localDoc.kind, 'requested', JSON.stringify(localDoc));
    const documentId = localDoc.documentId;
    const { rows: [docRow] } = await ownerPool.query<{ total_gross_minor: string }>(
      'SELECT total_gross_minor FROM public.accounting_documents WHERE id = $1::uuid',
      [documentId],
    );
    assert.ok(docRow);
    assert.equal(Number(docRow.total_gross_minor), 4719);
    const { rows: positions } = await ownerPool.query<{ description: string; total_gross_minor: string }>(
      'SELECT description, total_gross_minor FROM public.accounting_document_positions WHERE document_id = $1::uuid ORDER BY position_ordinal',
      [documentId],
    );
    const salesTaxLine = positions.find(line => line.description === 'sales tax');
    assert.ok(salesTaxLine, `expected sales tax line in ${JSON.stringify(positions)}`);
    assert.equal(Number(salesTaxLine.total_gross_minor), 319);
    const sumPositions = positions.reduce((sum, line) => sum + Number(line.total_gross_minor), 0);
    assert.equal(sumPositions, Number(docRow.total_gross_minor));
  } finally {
    if (server) {
      server.close();
      server.closeIdleConnections();
    }
    await Promise.all([
      bindings?.close(),
      runtimePool?.end(),
      ownerPool?.end(),
    ]);
    try {
      if (databaseCreated) await admin.query(`DROP DATABASE ${database}`);
    } finally {
      try { await admin.end(); }
      finally {
        if (stateDir) await rm(stateDir, { recursive: true, force: true });
      }
    }
  }
});
