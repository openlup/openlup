import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { createPostgresDataGateway } from '@openlup/platform/data';
import { createPostgresInvoiceStore } from '@openlup/platform/invoicing';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createCatalogPriceSetupHandlerV2, createPostgresCatalogPriceSetupV2Store } from '@openlup/platform/pricing';
import { createApplication } from '../host/server.ts';
import { composeNativeBindings } from '../host/native-composition.ts';
import { createOriginPolicy } from '../host/origin-policy.ts';
import { createPaidMailHost } from '../host/paid-mail.ts';
import type { CaptureValue } from '../host/private-capture.ts';
import { buildUsTaxMarketPack, createDeterministicUsTaxClient } from '../host/us-exclusive-tax.ts';
import { readStarterCatalogueRules } from '../host/editor-catalogue.ts';
import { applyDemoSeed, demonstrationMarker, provisionDemonstrationPublicationPassword } from '../installation/install.ts';
import { configurations } from '../owned/store.config.ts';
import { productPath, routes } from '../shared/routes.ts';
import type { StoreConfig } from '../shared/config.ts';

const PROP65_NOTICE = 'WARNING: This product can expose you to chemicals known to the State of California to cause cancer and birth defects or other reproductive harm. For more information go to www.P65Warnings.ca.gov.';

function buildUsStoreConfig(): StoreConfig {
  const base = structuredClone(configurations.supplements!);
  return {
    ...base,
    id: 'supplements-us',
    market: { ...base.market, country: 'US', currency: 'USD', timezone: 'America/New_York' },
    offer: {
      ...base.offer,
      shippingMinor: 500,
      freeShippingFromMinor: 10_000,
      products: base.offer.products.map((product, index) => ({
        ...product,
        unitPrice: { amountMinor: product.unitPrice.amountMinor, currency: 'USD' },
        ...(index === 0 ? { prop65Warning: PROP65_NOTICE } : {}),
      })),
    },
    purchase: {
      ...base.purchase,
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'US destination sales tax' },
      taxBasis: 'tax_exclusive',
      taxExclusive: {
        installationRef: 'starter-demo:supplements-us',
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

test('US tax-exclusive M2-A1 journey: pricing V2, destination_v2, Quote V2 dynamic NY/CA tax, Prop 65 (PDP/checkout/paid-mail), and sales tax draft line', async ({ page }, info) => {
  test.skip(info.project.name !== 'supplements', 'Run the US exclusive-tax E2E once against an isolated disposable PostgreSQL container');
  test.setTimeout(120_000);

  const usConfig = buildUsStoreConfig();
  const container = `starter-us-e2e-${process.pid}-${randomUUID().slice(0, 8)}`;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

  let ownerPool: pg.Pool | undefined;
  let migrationPool: pg.Pool | undefined;
  let runtimePool: pg.Pool | undefined;
  let stateDir: string | undefined;
  let bindings: Awaited<ReturnType<typeof composeNativeBindings>> | undefined;
  let server: ReturnType<typeof createApplication> | undefined;

  try {
    docker(
      'run', '--detach', '--name', container,
      '--tmpfs', '/var/lib/postgresql/data:rw',
      '--label', 'dev.disposable=1',
      '--label', `dev.disposable.owner.pid=${process.pid}`,
      '--label', `dev.disposable.host=${hostname()}`,
      '--label', `dev.disposable.started=${Math.floor(Date.now() / 1000)}`,
      '--env', 'POSTGRES_HOST_AUTH_METHOD=trust',
      '--env', 'POSTGRES_DB=neutral_store',
      '--publish', '127.0.0.1::5432',
      'postgres:16',
    );
    const endpoint = docker('port', container, '5432/tcp');
    const ownerUrl = `postgresql://postgres@${endpoint}/neutral_store`;
    const runtimeUrl = ownerUrl.replace('postgres@', 'starter_runtime@');

    ownerPool = new pg.Pool({ connectionString: ownerUrl });
    let pgReady = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        await ownerPool.query('SELECT 1');
        pgReady = true;
        break;
      } catch {
        await delay(100);
      }
    }
    assert.equal(pgReady, true, 'disposable PostgreSQL container did not become ready');
    for (const role of ['starter_runtime', 'starter_restore']) {
      await ownerPool.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    }

    const selection = {
      generation: 'qualified-v2' as const,
      roleMode: 'installer-managed' as const,
      bootstrapLogin: 'postgres',
      migrationLogin: 'postgres',
      runtimeLogin: 'starter_runtime',
      restoreLogin: 'starter_restore',
    };
    migrationPool = new pg.Pool({ connectionString: ownerUrl, options: qualifiedPostgresStartupOptions(selection) });
    const runner = createPlatformPostgresMigrationRunner({ connectionString: ownerUrl }, {
      installation: selection,
      poolFactory: () => migrationPool!,
    });
    await runner.apply();
    assert.equal((await runner.status()).pending.length, 0);
    await ownerPool.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
    const catalogueRules = readStarterCatalogueRules();
    const seedInstall = {
      connection: ownerPool,
      installRole: 'postgres',
      runtimeRole: 'starter_runtime',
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
       WHERE s.sku = 'ASTER-DAWN-60' AND pe.mode = 'one_time' AND pe.active AND pl.amount_basis = 'tax_exclusive'
       LIMIT 1`,
    );
    assert.ok(priceRow);
    // Deactivate seeded legacy subscription price rows so derived subscription policy governs cleanly.
    await ownerPool.query(
      "UPDATE public.price_entries SET active = false, valid_to = statement_timestamp() WHERE price_list_id = $1 AND mode = 'subscription' AND active",
      [priceRow.price_list_id],
    );

    runtimePool = new pg.Pool({ connectionString: runtimeUrl });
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
    const gateway = createPostgresDataGateway({ connectionString: runtimeUrl }, { poolFactory: () => runtimePool! });
    const runV2Apply = () => gateway.asActor({ role: 'authenticated', sub: adminActorId }, async db => {
      const handler = createCatalogPriceSetupHandlerV2({
        store: createPostgresCatalogPriceSetupV2Store(db),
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

    // Boot real host with real Quote V2 + Destination V2 + tax adapter wired to deterministic NY/CA client.
    stateDir = await mkdtemp(join(tmpdir(), 'starter-us-e2e-'));
    const pubPassFile = join(stateDir, 'publication-password');
    await provisionDemonstrationPublicationPassword(ownerPool, pubPassFile);
    const pubPass = readFileSync(pubPassFile, 'utf8').trim();
    const keyring = { current: randomBytes(32).toString('base64url') };
    await writeFile(join(stateDir, 'quote-key.json'), JSON.stringify(keyring), { mode: 0o600 });

    const port = await loopbackPort();
    const usBaseUrl = `http://127.0.0.1:${port}`;
    const originPolicy = createOriginPolicy(usConfig, port);
    const marketPack = buildUsTaxMarketPack(usConfig);
    const taxClient = createDeterministicUsTaxClient({
      accountRef: usConfig.purchase.taxExclusive!.accountRef,
      mode: usConfig.purchase.taxExclusive!.mode,
    });
    const providerTransportPath = new URL('../host/provider-transport.ts', import.meta.url);
    assert.equal(existsSync(providerTransportPath), true);
    const { composeProviderTaxClient } = await import('../host/provider-transport.ts');
    const taxAdapter = composeProviderTaxClient({
      installationRef: usConfig.purchase.taxExclusive!.installationRef,
      marketPack,
      client: taxClient as never,
      effects: {
        accepted: () => undefined,
        commit: () => undefined,
        reverse: () => undefined,
        findTransactionIdByReference: () => undefined,
      },
      now: () => new Date(),
    });

    bindings = await composeNativeBindings(runtimeUrl, originPolicy, usConfig, keyring, pubPass, { taxAdapter });
    assert.deepEqual(bindings.personalData?.missingContributors, []);

    server = createApplication(bindings, usConfig, port);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');

    // 1) PDP: verify Prop 65 warning and net base price, then add to cart.
    await page.goto(`${usBaseUrl}${productPath('dawn', 'en')}`);
    await expect(page.locator('[data-prop65="true"]')).toContainText('P65Warnings.ca.gov');
    await expect(page.locator('.price')).toContainText('$39.00');
    await page.getByRole('button', { name: /add|buy/i }).click();

    // 2) Checkout: verify subdivisionCode field, NY sales tax quote, and Prop 65 notice.
    await page.goto(`${usBaseUrl}${routes.checkout.en}`);
    const subdivisionInput = page.locator('input[name="subdivisionCode"]');
    await expect(subdivisionInput).toBeVisible();
    await expect(subdivisionInput).toHaveValue('NY');
    // Subtotal $39.00 + Shipping $5.00 = $44.00; NY 8.88% tax = round(3900*0.0888)=346 + round(500*0.0888)=44 = 390 ($3.90) -> Total $47.90
    await expect(page.locator('.summary')).toContainText('Sales tax');
    await expect(page.locator('.summary')).toContainText('$3.90');
    await expect(page.locator('.summary')).toContainText('$47.90');
    await expect(page.locator('.summary [data-prop65="true"]')).toContainText('P65Warnings.ca.gov');

    // 3) Switch destination state from NY -> CA and verify dynamic Quote V2 recalculation.
    const caQuotePromise = page.waitForResponse(res => res.url().endsWith('/api/actions/offer.validate'));
    await subdivisionInput.fill('CA');
    await subdivisionInput.press('Tab');
    await caQuotePromise;
    // CA 7.25% tax = round(3900*0.0725)=283 + round(500*0.0725)=36 = 319 ($3.19) -> Total $47.19
    await expect(page.locator('.summary')).toContainText('$3.19');
    await expect(page.locator('.summary')).toContainText('$47.19');

    // 4) Accept terms and place order; verify commerce_orders persists tax_minor + tax_calculation_id.
    await page.locator('input[name="termsAccepted"]').check();
    await expect(page.locator('input[name="termsAccepted"]')).toBeChecked();
    const createResponsePromise = page.waitForResponse(res => res.url().endsWith('/api/actions/checkout.create'));
    await page.locator('button[type="submit"]').click();
    const createResponse = await createResponsePromise;
    const createBody = await createResponse.json() as { ok: boolean; value?: { orderRef: string; token?: string } };
    assert.equal(createBody.ok, true, JSON.stringify(createBody));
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
    await page.getByRole('link', { name: /complete payment/i }).click();
    const simulatePaidBtn = page.getByRole('button', { name: 'Simulate successful payment' });
    await expect(simulatePaidBtn).toBeVisible();
    await simulatePaidBtn.click();
    await expect(page.locator('[data-openlup-state="paid"]')).toBeVisible();

    // 6) Paid-order email: verify tax_minor ($3.19) + Prop 65 notice are rendered.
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
    assert.match(paidMail.body, /Sales tax: \$3\.19/);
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
      migrationPool?.end(),
    ]);
    try { docker('rm', '--force', container); } catch { /* ignore cleanup error */ }
    if (stateDir) await rm(stateDir, { recursive: true, force: true });
  }
});
