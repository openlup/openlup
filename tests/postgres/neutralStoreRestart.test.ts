/** `./lifecycle up` runs the demonstration seed again. It must keep what an operator changed and refuse what somebody altered by hand. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { createDirectOperatorInvitationStore, createPostgresOperatorIdentityStore } from '@openlup/platform/identity';
import { readRenewalStockProtectionPolicy } from '@openlup/platform/inventory';
import { checkStoreBrief, type StoreBrief } from '@openlup/platform/lifecycle';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createCatalogPriceSetupHandler, createPostgresCatalogPriceSetupStore } from '@openlup/platform/pricing';
import { readSubscriptionRescheduleTimeZonePolicy } from '@openlup/platform/subscriptions';
import { dispatchAction, type ApplicationBindings } from '../../examples/neutral-store/host/bindings.ts';
import { reminderCapabilities } from '../../examples/neutral-store/host/checkout-reminders.ts';
import { demonstrationMarkerQuery, storeMarker } from '../../examples/neutral-store/host/demonstration-marker.ts';
import { demoIdentifier } from '../../examples/neutral-store/host/editor-catalogue.ts';
import { resolveDatabasePolicyConfig, resolveSizedPolicy, starterTermsAdmission } from '../../examples/neutral-store/host/editor-ports.ts';
import { composeNativeBindings, resolveProviderBindingStatus } from '../../examples/neutral-store/host/native-composition.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import type { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { retryHours } from '../../examples/neutral-store/host/renewal-review.ts';
import { runScheduledCare, runScheduledRenewal, runScheduledTaxPosting } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { createPostgresSessionStore } from '../../examples/neutral-store/host/sessions.ts';
import { createApplication } from '../../examples/neutral-store/host/server.ts';
import { referenceCardProvider, usesExplicitLocalTestTaxTable } from '../../examples/neutral-store/host/us-exclusive-tax.ts';
import { runSandboxInvoices, storeWorkerJobs } from '../../examples/neutral-store/host/worker.ts';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { operatorRosterSql } from '../../examples/neutral-store/installation/operator-roster.ts';
import { checkoutWavePolicy } from '../../examples/neutral-store/owned/acquisition-policy.ts';
import { buildDemoSeed } from '../../examples/neutral-store/owned/demo-seed.ts';
import { configurationFromBrief, selectConfiguration } from '../../examples/neutral-store/owned/store.config.ts';
import { assertConfig, type StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { actionPath, storefrontV1Path } from '../../examples/neutral-store/shared/action-path.ts';
import { checkoutScopeHeader } from '../../examples/neutral-store/shared/route-table.ts';
import { isRecord, validateCart } from '../../examples/neutral-store/shared/offer.ts';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer,
  reservePort, waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

const customQuoteShipping = vi.hoisted(() => ({
  resolver: null as null | ((input: { subtotalGrossMinor: number; currency: string }) => Promise<{
    shippingGrossMinor: number;
    hasShipping: boolean;
    shippingTerms?: { version: 'shipping-threshold.v1'; currency: string; flatMinor: number; freeThresholdMinor: number };
    discounts: [];
    codeRejections: [];
    codeRejectionDetails: [];
  }>),
}));
vi.mock('../../examples/neutral-store/owned/quote-shipping.ts', async original => {
  const actual = await original<typeof import('../../examples/neutral-store/owned/quote-shipping.ts')>();
  return {
    ...actual,
    createQuoteShipping: ((storeConfig, deps, resolver) => {
      if (resolver) return actual.createQuoteShipping(storeConfig, deps, resolver);
      if (customQuoteShipping.resolver) {
        const active = customQuoteShipping.resolver;
        return actual.createQuoteShipping(storeConfig, deps, input => active(input));
      }
      return actual.createQuoteShipping(storeConfig, deps);
    }) as typeof actual.createQuoteShipping,
  };
});

const config = structuredClone(selectConfiguration()), principalId = randomUUID();
const seed = buildDemoSeed(config), seeded = seed.prices.find(row => row.mode === 'one_time')!;
let container: PostgresContainer | undefined;
let owner: Pool, migration: Pool, runtime: Pool, runtimeUrl: string;
const start = () => applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
  stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [] }),
  close: async () => {} });

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Restart proof requires Docker PostgreSQL');
  container = await runPostgresContainer({ name: `starter-restart-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Restart PostgreSQL unavailable');
  // One connection keeps the seed's transaction on one session.
  owner = new Pool({ connectionString: container.connectionString, max: 1 });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  // Snapshot the cleanly migrated schema before seeding so brief-projection cases clone isolated databases quickly.
  await migration.end();
  await owner.end();
  const tplAdminUrl = new URL(container.connectionString); tplAdminUrl.pathname = '/postgres';
  const tplAdmin = new Pool({ connectionString: tplAdminUrl.toString(), max: 1 });
  try { await tplAdmin.query('CREATE DATABASE brief_projection_template TEMPLATE neutral_store'); } finally { await tplAdmin.end(); }
  owner = new Pool({ connectionString: container.connectionString, max: 1 });
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  const url = new URL(container.connectionString); url.username = 'starter_runtime'; url.password = 'synthetic-conformance';
  runtimeUrl = url.toString(); runtime = new Pool({ connectionString: runtimeUrl });
  await start();
  await owner.query("SELECT public.commerce_capture_offer_policy_v2_legacy_baseline()");
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,'operator@example.test')", [principalId]);
  await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [principalId]);
}, postgresSetupTimeoutMs);
afterAll(async () => { await closePostgres(container, [owner, runtime].filter(Boolean)); }, postgresTeardownTimeoutMs);

const prices = async () => (await owner.query('SELECT to_jsonb(e) AS row FROM public.price_entries e ORDER BY id')).rows.map(entry => entry.row);

async function changePrice(expected: { entryId: string; unitPriceMinor: number }, unitPriceMinor: number) {
  const db = await owner.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE authenticated');
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: principalId, role: 'authenticated' })]);
    const answer = await createCatalogPriceSetupHandler({ store: createPostgresCatalogPriceSetupStore(db),
      authorizeOperator: async () => ({ actorId: principalId }) }).apply({ schemaVersion: 1, commandKey: randomUUID(),
      variantId: seeded.variant_id, priceListId: seeded.price_list_id, mode: 'one_time', minQty: 1, amountKind: 'gross',
      unitPriceMinor, expected }, undefined);
    if (answer.outcome !== 'committed') throw new Error(JSON.stringify(answer));
    await db.query('COMMIT');
    return { entryId: answer.receipt.current.entryId, unitPriceMinor };
  } catch (error) { await db.query('ROLLBACK'); throw error; }
  finally { db.release(); }
}

it('a restart keeps every price that an operator changed and never restores the seeded one', async () => {
  const original = { entryId: seeded.id, unitPriceMinor: seeded.unit_price_minor };
  const second = await changePrice(original, seeded.unit_price_minor + 100);
  const changed = await prices();
  await start();
  expect(await prices()).toEqual(changed);
  // Going back to the seeded amount is a third row, not the seeded row again.
  const third = await changePrice(second, seeded.unit_price_minor);
  expect(third.entryId).not.toBe(seeded.id);
  const returned = await prices();
  await start();
  expect(await prices()).toEqual(returned);
  expect(returned.filter(row => row.variant_id === seeded.variant_id && row.active).map(row => row.id)).toEqual([third.entryId]);

  for (const [id, change] of [
    [seeded.id, 'unit_price_minor=unit_price_minor+1'], [seeded.id, "valid_to=valid_to-interval '1 microsecond'"],
    [second.entryId, 'unit_price_minor=unit_price_minor+1'], [third.entryId, 'unit_price_minor=unit_price_minor+1'],
    [seeded.id, 'active=true,valid_to=NULL'], [second.entryId, 'active=true,valid_to=NULL'], [third.entryId, 'active=false'], [third.entryId, 'active=false,valid_to=now(),updated_at=now()'],
  ] as const) {
    const before = (await owner.query('SELECT * FROM public.price_entries WHERE id=$1', [id])).rows[0];
    await owner.query(`UPDATE public.price_entries SET ${change} WHERE id=$1`, [id]);
    await expect(start(), change).rejects.toThrow('starter_price_seed_conflict');
    await owner.query(`UPDATE public.price_entries e SET (unit_price_minor,active)=($2,$3) WHERE id=$1`, [id, before.unit_price_minor, before.active]);
    await owner.query(`UPDATE public.price_entries e SET valid_to=(o.row->>'valid_to')::timestamptz,updated_at=(o.row->>'updated_at')::timestamptz
      FROM (SELECT $2::jsonb AS row) o WHERE id=$1`, [id, JSON.stringify(returned.find(row => row.id === id))]);
  }
  // Moving the end of a row together with the start of the next keeps the chain closed. For the last pair, only the
  // start recorded for the current price shows it: no later receipt names that price as the previous one.
  const moved = async (interval: string) => {
    await owner.query("UPDATE public.price_entries SET valid_to=valid_to+$2::interval,updated_at=updated_at+$2::interval WHERE id=$1", [second.entryId, interval]);
    await owner.query('UPDATE public.price_entries SET valid_from=valid_from+$2::interval WHERE id=$1', [third.entryId, interval]);
  };
  await moved('-1 microsecond');
  await expect(start()).rejects.toThrow('starter_price_seed_conflict');
  await moved('1 microsecond');
  await start();
  expect(await prices()).toEqual(returned);
}, 60_000);

it('a seeded price that was closed without an operator command stops the restart', async () => {
  const other = seed.prices.find(row => row.mode === 'one_time' && row.variant_id !== seeded.variant_id)!;
  const before = (await prices()).find(row => row.id === other.id);
  await owner.query('UPDATE public.price_entries SET active=false,valid_to=now(),updated_at=now() WHERE id=$1', [other.id]);
  await expect(start()).rejects.toThrow('starter_price_seed_conflict');
  await owner.query('UPDATE public.price_entries SET active=true,valid_to=NULL,updated_at=$2 WHERE id=$1', [other.id, before.updated_at]);
  await start();
});

it('a restart keeps the stock that an operator counted', async () => {
  const bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(config, 4319), config);
  try {
    const { accessToken } = await createPostgresSessionStore(owner, false).issuer('operator').issue({ principalId, email: 'operator@example.test', role: 'admin' });
    const sku = config.offer.products[0]!.sku;
    expect(await bindings.actions['operator.stockCount']!({ sku, quantity: 3 }, { config, commandKey: randomUUID(),
      actor: { operatorRef: principalId, customerRef: null, sessionToken: accessToken } })).toMatchObject({ ok: true });
    // The panel lists an installed product for a price change through its variant.
    expect(await bindings.actions['operator.catalogStockList']!({}, { config, commandKey: randomUUID(),
      actor: { operatorRef: principalId, customerRef: null, sessionToken: accessToken } })).toMatchObject({ ok: true,
      value: { items: expect.arrayContaining([expect.objectContaining({ sku, availableQuantity: 3, variantId: seed.skus.find(row => row.sku === sku)!.id })]) } });
    await owner.query(`INSERT INTO public.catalog_skus(product_id,sku,title,status) SELECT product_id,'RESTART-DRAFT','Draft','draft'
      FROM public.catalog_skus WHERE sku=$1`, [sku]);
    const answer = await bindings.actions['operator.catalogStockList']!({ includeSku: 'RESTART-DRAFT' }, { config, commandKey: randomUUID(),
      actor: { operatorRef: principalId, customerRef: null, sessionToken: accessToken } }) as { value: { items: { sku: string }[] } };
    const draft = answer.value.items.find(row => row.sku === 'RESTART-DRAFT');
    expect(draft).toBeDefined();
    expect(draft).not.toHaveProperty('variantId');
    await start();
    expect((await owner.query('SELECT for_sale_quantity::int AS quantity FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2',
      [`starter-demo:${config.id}`, sku])).rows).toEqual([{ quantity: 3 }]);
  } finally { await bindings.close(); }
});


describe('store brief projection, US local test tax table, occupied transitions, unbound provider refusals, and operator safety', () => {
const acceptanceKey = { current: 'k'.repeat(48) };
const publicOrigin = 'http://127.0.0.1:4891';
let briefAdmin: Pool;
const templateDb = 'brief_projection_template';
let dbCounter = 0;

async function checkedConfig(draft: Record<string, unknown>, key: string): Promise<StoreConfig> {
  const dir = mkdtempSync(join(tmpdir(), 'openlup-brief-pg-'));
  try {
    const briefPath = join(dir, 'store.brief.json');
    writeFileSync(briefPath, JSON.stringify(draft));
    const checked = await checkStoreBrief({ briefPath, recheck: 'test' });
    if (checked.status !== 'valid') {
      throw new Error(`Invalid test brief: ${JSON.stringify(checked.findings)}`);
    }
    const withGtin: StoreBrief = {
      ...checked.brief,
      products: checked.brief.products.map(product => ({ ...product, gtin: product.gtin ?? '0000000000017' })),
    };
    return configurationFromBrief(withGtin, key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function baseBrief(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 'openlup.brief/v1',
    store: { id: 'northleaf', mode: 'test_store' },
    brand: {
      name: 'Northleaf Goods',
      strapline: 'Daily essentials',
      description: 'Independent storefront.',
      supportEmail: 'help@northleaf.example',
      colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' },
      hero: { alt: 'Products', title: 'Daily goods', body: 'Choose your routine.' },
    },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    products: [{
      slug: 'jar-one', sku: 'JAR-01', name: 'Jar One', description: 'Everyday jar.',
      details: 'Details.', contents: '1 unit', price: '50.00', subscribable: true, stock: 25, netWeightG: 200,
    }],
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountPercent: '10' },
    shipping: { flat: '0.00' },
    tax: { mode: 'not_calculated_test_only' },
    providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' },
    target: { kind: 'local' },
    ...overrides,
  };
}

function dbUrl(database: string, user = 'postgres') {
  const url = new URL(container!.connectionString);
  url.pathname = `/${database}`;
  url.username = user;
  url.password = 'synthetic-conformance';
  return url.toString();
}

function memoryCapture() {
  const records = new Map<string, Record<string, unknown>>();
  return {
    records,
    port: {
      async writeOnce(key: string, record: never) { if (!records.has(key)) records.set(key, structuredClone(record)); },
      async replace(key: string, previous: never, record: never) { expect(records.get(key)).toEqual(previous); records.set(key, structuredClone(record)); },
      async read(key: string) { return records.get(key) ?? null; },
    } as ReturnType<typeof createPrivateCapture>,
  };
}

async function createStoreDatabase(config: StoreConfig) {
  const database = `brief_proj_${++dbCounter}`;
  await briefAdmin.query(`CREATE DATABASE ${database} TEMPLATE ${templateDb}`);
  const owner = new Pool({ connectionString: dbUrl(database, 'postgres'), max: 2 });
  const runtimeUrl = dbUrl(database, 'starter_runtime');
  const runtime = new Pool({ connectionString: runtimeUrl, max: 4 });
  await owner.query(`COMMENT ON DATABASE ${database} IS '${storeMarker(config)}'`);
  const seed = (nextConfig = config) => applyDemoSeed(nextConfig, {
    connection: owner,
    installRole: 'postgres',
    runtimeRole: 'starter_runtime',
    stock: createPostgresFulfillmentStockSyncPort(runtime, {
      sourceKey: `starter-demo:${nextConfig.id}`,
      readLocalInventoryStock: async () => [],
    }),
    close: async () => {},
  });
  await seed(config);
  return {
    database,
    owner,
    runtime,
    runtimeUrl,
    seed,
    async close() {
      await runtime.end();
      await owner.end();
    },
  };
}

function anonContext(config: StoreConfig) {
  return {
    config,
    commandKey: randomUUID(),
    actor: {
      customerRef: null,
      operatorRef: null,
      requesterKey: randomUUID().replaceAll('-', '').repeat(2),
      requestOrigin: 'http://localhost:4319',
    },
  } as never;
}

function cartInput(
  config: StoreConfig,
  options: {
    sku: string;
    mode: 'one_time' | 'subscription';
    email?: string;
    subdivisionCode?: string;
    postalCode?: string;
    city?: string;
  },
) {
  const email = options.email ?? `${randomUUID()}@example.test`;
  return {
    locale: config.market.locales[0] ?? 'en',
    email,
    configuration: config.id,
    country: config.market.country,
    ...(options.subdivisionCode
      ? { subdivisionCode: options.subdivisionCode }
      : config.market.country === 'US' ? { subdivisionCode: 'NY' } : {}),
    termsAccepted: true,
    termsRevision: config.legal.revision,
    firstName: 'Example',
    lastName: 'Buyer',
    phone: '555010100',
    line1: '100 Market Street',
    city: options.city ?? (config.market.country === 'US' ? 'New York' : 'Warsaw'),
    postalCode: options.postalCode ?? (config.market.country === 'US' ? '10001' : '00-001'),
    acquisitionCapability: 'subscription-acquisition.v1',
    cart: {
      schemaVersion: 1,
      configuration: config.id,
      mode: options.mode,
      cadenceDays: options.mode === 'subscription' ? config.offer.defaultCadenceDays : null,
      lines: [{ sku: options.sku, quantity: 1 }],
    },
  };
}

async function buyCart(bindings: ApplicationBindings, config: StoreConfig, options: Parameters<typeof cartInput>[1]) {
  const input = cartInput(config, options);
  const { email } = input;
  const quote = await dispatchAction(bindings, 'offer.validate', input, anonContext(config));
  if (!quote.ok) throw new Error(`offer.validate failed: ${JSON.stringify(quote)}`);
  const qv = quote.value as { expectedTotal: unknown; renewalNotice?: object; quoteAcceptance?: string };
  const created = await dispatchAction(bindings, 'checkout.create', {
    ...input,
    ...qv.renewalNotice,
    expectedTotal: qv.expectedTotal,
    ...(qv.quoteAcceptance ? { quoteAcceptance: qv.quoteAcceptance } : {}),
  }, anonContext(config));
  if (!created.ok) throw new Error(`checkout.create failed: ${JSON.stringify(created)}`);
  const cv = created.value as { orderRef: string; token: string };
  const paid = await dispatchAction(bindings, 'payment.simulate', {
    orderRef: cv.orderRef,
    token: cv.token,
    outcome: 'captured',
  }, anonContext(config));
  if (!paid.ok) throw new Error(`payment.simulate failed: ${JSON.stringify(paid)}`);
  return { email, orderRef: cv.orderRef, token: cv.token, quote: quote.value };
}

beforeAll(async () => {
  briefAdmin = new Pool({ connectionString: dbUrl('postgres', 'postgres'), max: 2 });
}, postgresSetupTimeoutMs);

afterAll(async () => {
  await briefAdmin?.end();
}, postgresTeardownTimeoutMs);

it('shares a subscription receipt across legacy and v1 HTTP and reads the buyer agreement after OTP', async () => {
  const config = await checkedConfig(baseBrief({
    tax: { mode: 'us_exclusive_test_table' }, offer: { leadingMode: 'one_time' },
    providers: { payments: 'simulator', email: 'capture', tax: 'local-test-table', shipping: 'manual' },
  }), '0000000000000001');
  const db = await createStoreDatabase(config);
  const captureDirectory = mkdtempSync(join(tmpdir(), 'local-checkout-'));
  let bindings: ApplicationBindings | undefined;
  let server: ReturnType<typeof createApplication> | undefined;
  try {
    const port = await reservePort();
    const policy = createOriginPolicy(config, port);
    // Same store name and policies, different brief. Nothing else may query this database.
    const foreign = { ...config, soleStore: '0000000000000002' };
    const queries = vi.spyOn(Client.prototype, 'query');
    try {
      await expect(composeNativeBindings(db.runtimeUrl, policy, foreign, acceptanceKey, 'invalid',
        { captureDirectory, localStorefrontTrial: true })).rejects.toMatchObject({ code: 'store_mode_mismatch' });
      expect(queries.mock.calls.map(args => args[0])).toEqual([demonstrationMarkerQuery]);
    } finally {
      queries.mockRestore();
    }
    for (const optIn of [undefined, 'false']) {
      const options = { captureDirectory };
      // Exercise an untyped harness passing a string instead of the literal boolean.
      if (optIn !== undefined) Reflect.set(options, 'localStorefrontTrial', optIn);
      const off = await composeNativeBindings(db.runtimeUrl, policy, config, acceptanceKey, undefined, options);
      try {
        expect(off.localStorefrontTrial).toBeUndefined();
      } finally {
        await off.close();
      }
    }
    for (const declaration of [{ paymentRailMode: 'live' }, { paymentAdapter: {} }]) {
      const trial = { captureDirectory, localStorefrontTrial: true as const };
      Object.assign(trial, declaration);
      const refused = await composeNativeBindings(db.runtimeUrl, policy, config, acceptanceKey, undefined, trial)
        .then(async unexpected => { await unexpected.close(); return null; }, error => error);
      const path = 'options.' + Object.keys(declaration)[0];
      expect(refused).toMatchObject({ code: 'payment_test_key_required', path, observed: expect.stringContaining(path),
        fix: expect.stringContaining('composeNativeBindings'), recheck: expect.stringContaining('application.status') });
      expect(refused.fix).toContain(path);
      expect(refused.message).not.toMatch(/providerBindings|owned\/|lifecycle up/u);
    }
    bindings = await composeNativeBindings(db.runtimeUrl, policy, config, acceptanceKey,
      undefined, { captureDirectory, localStorefrontTrial: true, paymentRailMode: 'test' });
    expect(bindings.localStorefrontTrial).toBe(config);
    server = createApplication(bindings, config, port, { dataMode: 'database' }).listen(port, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test_port_required');
    const origin = 'http://127.0.0.1:' + address.port;
    let cookie: string | undefined;
    async function post(path: string, input: unknown, key = randomUUID(), scope?: string) {
      const response = await fetch(origin + path, { method: 'POST', redirect: 'error', body: JSON.stringify(input),
        headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1', 'idempotency-key': key,
          ...(scope ? { [checkoutScopeHeader]: scope } : {}), ...(cookie ? { cookie } : {}) } });
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json() as { ok: boolean; value: Record<string, unknown>; code?: string; replayed?: boolean; fix?: string; docs?: string };
      if (!response.ok || !body.ok) {
        throw Object.assign(new Error(path + ' refused ' + (body.code ?? String(response.status))), { fix: body.fix, docs: body.docs });
      }
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return body;
    }
    const status = async () => (await post(storefrontV1Path('application.status'), {})).value;
    expect(await status()).toMatchObject({ contractVersion: 'openlup.storefront/v1', configuration: config.id,
      operations: { 'checkout.create': { supported: true, bound: true, verified: 'unknown' },
        'storefront.catalogue': { bound: true, authorized: true }, 'account.read': { authorized: false } } });
    expect((await post(storefrontV1Path('storefront.catalogue'), {})).value.products).toHaveLength(1);
    const { termsAccepted, ...input } = cartInput(config, { sku: 'JAR-01', mode: 'subscription' });
    await expect(post(storefrontV1Path('offer.validate'), input)).rejects.toThrow('starter_input_invalid');
    const { value: quote } = await post(storefrontV1Path('offer.validate'), { ...input, checkoutScope: true });
    if (typeof quote.checkoutScope !== 'string' || !isRecord(quote.renewalNotice)) throw new Error('review_required');
    const body = { ...input, termsAccepted, ...quote.renewalNotice, expectedTotal: quote.expectedTotal,
      ...(typeof quote.quoteAcceptance === 'string' ? { quoteAcceptance: quote.quoteAcceptance } : {}) };
    const key = randomUUID();
    const otherScope = (quote.checkoutScope.startsWith('0') ? '1' : '0') + quote.checkoutScope.slice(1);
    const orders = async () => (await db.owner.query('SELECT count(*) FROM public.commerce_orders')).rows[0].count;
    const before = await orders();
    for (const scope of [undefined, 'invalid']) {
      await expect(post(storefrontV1Path('checkout.create'), body, key, scope)).rejects.toMatchObject({
        message: expect.stringContaining('starter_input_invalid'), fix: expect.stringContaining(checkoutScopeHeader),
        docs: expect.stringMatching(/ownership\.md#local-storefront-http-trial$/u),
      });
    }
    await expect(post(storefrontV1Path('checkout.create'), body, key, otherScope)).rejects.toThrow('starter_checkout_review_session_changed');
    expect(await orders()).toBe(before);
    const { value: created } = await post(actionPath('checkout.create'), body, key, quote.checkoutScope);
    const orderRef = created.orderRef;
    const intents = async () => (await db.owner.query('SELECT id FROM public.commerce_settlement_intents WHERE order_id=$1', [orderRef])).rows;
    const initial = await intents();
    expect(initial).toHaveLength(1);
    const replay = await post(storefrontV1Path('checkout.create'), body, key, quote.checkoutScope);
    expect(replay).toMatchObject({ replayed: true, value: { orderRef, total: quote.expectedTotal } });
    const resume = () => post(storefrontV1Path('checkout.continuation'), { action: 'resume', checkoutScope: quote.checkoutScope, locale: 'en' }, key);
    await expect(post(storefrontV1Path('checkout.continuation'),
      { action: 'resume', checkoutScope: otherScope, locale: 'en' }, key)).rejects.toThrow('starter_checkout_session_changed');
    const { value: resumed } = await resume();
    expect(resumed).toMatchObject({ orderRef, total: quote.expectedTotal });
    const ref = { orderRef, token: resumed.token };
    expect((await post(storefrontV1Path('checkout.payment'), { action: 'inspect', ...ref })).value.orderRef).toBe(orderRef);
    expect((await db.owner.query("SELECT 1 FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=$1 AND status='held'", [orderRef])).rowCount).toBe(1);
    await post(actionPath('payment.simulate'), { ...ref, outcome: 'captured' });
    expect((await resume()).value).toMatchObject({ orderRef, status: 'paid' });
    expect(await intents()).toEqual(initial);
    const paid = await db.owner.query(`SELECT a.subscription_id FROM public.subscription_activations a
      JOIN public.commerce_settlement_intents i ON i.order_id=a.order_id
      JOIN public.payment_simulator_attempts p ON p.settlement_intent_id=i.id
      WHERE a.order_id=$1 AND a.state='active' AND i.status='settled'`, [orderRef]);
    expect(paid.rows).toHaveLength(1);
    const email = input.email;
    await post('/api/auth/customer/otp/request', { email });
    const delivery = readFileSync(join(captureDirectory, 'identity.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { email: string; kind: string; code: string })
      .find(row => row.email === email && row.kind === 'customer_otp');
    if (!delivery || !/^\d{6}$/u.test(delivery.code)) throw new Error('customer_code_missing');
    await post('/api/auth/customer/otp/verify', { email, code: delivery.code });
    expect(await status()).toMatchObject({ operations: { 'account.read': { authorized: true, verified: 'unknown' } } });
    const account = await post(storefrontV1Path('account.read'), {});
    expect(Object.keys(account.value)).toEqual(['renewal']);
    expect(account.value).toMatchObject({ renewal: { subscriptions: [{ subscriptionId: paid.rows[0].subscription_id }] } });
    expect((await post(storefrontV1Path('checkout.read'), { orderRef })).value.orderRef).toBe(orderRef);
  } finally {
    if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
    await bindings?.close();
    await db.close();
    rmSync(captureDirectory, { recursive: true, force: true });
  }
}, 60_000);

it('calculates exact US tax-exclusive cents by shipping state on initial purchase and recurring renewal', async () => {
  const config = await checkedConfig(baseBrief({
    store: { id: 'cedar-us', mode: 'test_store' },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    tax: { mode: 'us_exclusive_test_table' },
    offer: { leadingMode: 'one_time' },
    products: [{
      slug: 'cedar-oil', sku: 'CEDAR-OIL', name: 'Cedar Oil', description: 'Cedar oil.',
      details: 'Details.', contents: '100 ml', price: '34.00', subscribable: true, stock: 25, netWeightG: 150,
    }],
    plans: { cadencesDays: [30], defaultCadenceDays: 30, discountPercent: '10' },
    shipping: { flat: '0.00' },
    providers: { payments: 'simulator', email: 'capture', tax: 'local-test-table', shipping: 'manual' },
  }), '0000000000000001');
  config.renewal.enabled = true;
  config.renewal.sandbox.initial = 'succeeded';
  expect(usesExplicitLocalTestTaxTable(config)).toBe(true);
  expect(resolveProviderBindingStatus(config).tax).toEqual({
    requested: 'local-test-table',
    bound: true,
    boundKind: 'local-test-table',
    localDefault: true,
  });

  const db = await createStoreDatabase(config);
  // Compose WITHOUT passing taxLifecycle or taxAdapter: local-test-table auto-wires cleanly.
  const bindings = await composeNativeBindings(db.runtimeUrl, createOriginPolicy(config, 4319), config, acceptanceKey);
  try {
    const ny = await buyCart(bindings, config, {
      sku: 'CEDAR-OIL', mode: 'subscription', subdivisionCode: 'NY', city: 'New York', postalCode: '10001',
    });
    const or = await buyCart(bindings, config, {
      sku: 'CEDAR-OIL', mode: 'subscription', subdivisionCode: 'OR', city: 'Portland', postalCode: '97201',
    });

    // $34.00 with 10% subscription discount = 3060c net; NY 8.88% = 272c tax -> 3332c total; OR 0.00% = 0c -> 3060c.
    const initialOrders = (await db.owner.query<{ id: string; tax_minor: number; total_amount_minor: number }>(
      'SELECT id, tax_minor::int, total_amount_minor::int FROM public.commerce_orders WHERE id = ANY($1::uuid[])',
      [[ny.orderRef, or.orderRef]],
    )).rows;
    const nyInitial = initialOrders.find(row => row.id === ny.orderRef);
    const orInitial = initialOrders.find(row => row.id === or.orderRef);
    expect(nyInitial).toMatchObject({ tax_minor: 272, total_amount_minor: 3332 });
    expect(orInitial).toMatchObject({ tax_minor: 0, total_amount_minor: 3060 });

    const activations = (await db.owner.query<{ order_id: string; subscription_id: string; next_cycle_at: Date }>(
      `SELECT a.order_id, a.subscription_id, s.next_cycle_at
       FROM public.subscription_activations a
       JOIN public.subscriptions s ON s.id = a.subscription_id
       WHERE a.order_id = ANY($1::uuid[])`,
      [[ny.orderRef, or.orderRef]],
    )).rows;
    expect(activations).toHaveLength(2);
    const nySub = activations.find(row => row.order_id === ny.orderRef)!;
    const orSub = activations.find(row => row.order_id === or.orderRef)!;
    // Age cycle 0 and schedule cycle 1 due at the database's current clock so tax quote expiry aligns with PostgreSQL time.
    await db.owner.query(
      "UPDATE public.subscription_cycles SET scheduled_at = now() - interval '31 days' WHERE subscription_id = ANY($1::uuid[])",
      [[nySub.subscription_id, orSub.subscription_id]],
    );
    await db.owner.query(
      "UPDATE public.subscriptions SET next_cycle_at = now() - interval '3 minutes' WHERE id = ANY($1::uuid[])",
      [[nySub.subscription_id, orSub.subscription_id]],
    );

    // Call runScheduledRenewal WITHOUT an explicit taxLifecycle override so it exercises the real worker/CLI ownedTaxLifecycle path.
    const capture = memoryCapture();
    const renewed = await runScheduledRenewal(db.runtimeUrl, config, {
      publicOrigin,
      capture: capture.port,
    });
    expect(renewed).toMatchObject({
      renewals: expect.arrayContaining([
        expect.objectContaining({ subscriptionId: nySub.subscription_id, status: 'succeeded' }),
        expect.objectContaining({ subscriptionId: orSub.subscription_id, status: 'succeeded' }),
      ]),
    });

    const renewalOrders = (await db.owner.query<{ subscription_id: string; tax_minor: number; total_amount_minor: number }>(
      `SELECT op.subscription_id, o.tax_minor::int, o.total_amount_minor::int
       FROM public.subscription_renewal_operations op
       JOIN public.commerce_orders o ON o.renewal_operation_id = op.id
       WHERE op.subscription_id = ANY($1::uuid[])`,
      [[nySub.subscription_id, orSub.subscription_id]],
    )).rows;
    expect(renewalOrders.find(row => row.subscription_id === nySub.subscription_id)).toMatchObject({ tax_minor: 272, total_amount_minor: 3332 });
    expect(renewalOrders.find(row => row.subscription_id === orSub.subscription_id)).toMatchObject({ tax_minor: 0, total_amount_minor: 3060 });
  } finally {
    await bindings.close();
    await db.close();
  }
}, 60_000);

it('preserves existing active subscriptions across renewal, account self-service, cancellation, notices, worker jobs, and restart after switching an occupied store to one_time_only', async () => {
  const initialConfig = await checkedConfig(baseBrief({
    store: { id: 'oak-switch', mode: 'test_store' },
    offer: { leadingMode: 'one_time' },
    products: [{
      slug: 'oak-tea', sku: 'OAK-TEA', name: 'Oak Tea', description: 'Oak tea.',
      details: 'Details.', contents: '100 g', price: '50.00', subscribable: true, stock: 30, netWeightG: 100,
    }],
    plans: { cadencesDays: [30], defaultCadenceDays: 30, discountPercent: '10' },
  }), '0000000000000002');
  initialConfig.renewal.enabled = true;
  initialConfig.renewal.sandbox.initial = 'succeeded';

  const db = await createStoreDatabase(initialConfig);
  let subA: { subscriptionId: string; clientId: string; nextCycleAt: Date };
  let subB: { subscriptionId: string; clientId: string; principalId: string; email: string };
  let agreedTermA: { unit_amount_minor: number };
  try {
    const initialBindings = await composeNativeBindings(db.runtimeUrl, createOriginPolicy(initialConfig, 4319), initialConfig, acceptanceKey);
    try {
      const buyA = await buyCart(initialBindings, initialConfig, { sku: 'OAK-TEA', mode: 'subscription' });
      const buyB = await buyCart(initialBindings, initialConfig, { sku: 'OAK-TEA', mode: 'subscription' });
      const rows = (await db.owner.query<{ order_id: string; subscription_id: string; client_id: string; next_cycle_at: Date }>(
        `SELECT a.order_id, a.subscription_id, s.client_id, s.next_cycle_at
         FROM public.subscription_activations a
         JOIN public.subscriptions s ON s.id = a.subscription_id
         WHERE a.order_id = ANY($1::uuid[])`,
        [[buyA.orderRef, buyB.orderRef]],
      )).rows;
      const rowA = rows.find(row => row.order_id === buyA.orderRef)!;
      const rowB = rows.find(row => row.order_id === buyB.orderRef)!;
      subA = { subscriptionId: rowA.subscription_id, clientId: rowA.client_id, nextCycleAt: rowA.next_cycle_at };
      // Link Sub B's customer to an account principal so /account self-service and cancellation run cleanly.
      const principalId = randomUUID();
      await db.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [principalId, buyB.email]);
      await db.owner.query('UPDATE public.clients SET principal_id = $1 WHERE id = $2', [principalId, rowB.client_id]);
      subB = { subscriptionId: rowB.subscription_id, clientId: rowB.client_id, principalId, email: buyB.email };
      agreedTermA = (await db.owner.query<{ unit_amount_minor: number }>(
        'SELECT unit_amount_minor::int FROM public.subscription_renewal_term_lines WHERE subscription_id = $1',
        [subA.subscriptionId],
      )).rows[0]!;
    } finally {
      await initialBindings.close();
    }

    // Transition the occupied store's storefront offer to one_time_only (same store identity & database).
    const oneTimeConfig: StoreConfig = {
      ...structuredClone(initialConfig),
      subscriptionOffers: {
        classic: { ...structuredClone(initialConfig.subscriptionOffers.classic), bySku: {} },
        sized: { ...structuredClone(initialConfig.subscriptionOffers.sized), bySku: {} },
      },
      offer: {
        ...structuredClone(initialConfig.offer),
        commercialProfile: 'one_time_only',
        leadingMode: 'one_time',
        permittedPurchaseModes: ['one_time'],
        products: initialConfig.offer.products.map(product => ({ ...product, permittedPurchaseModes: ['one_time'] as const })),
      },
    };
    await db.seed(oneTimeConfig);
    const switchedBindings = await composeNativeBindings(db.runtimeUrl, createOriginPolicy(oneTimeConfig, 4319), oneTimeConfig, acceptanceKey);
    try {
      // New subscription checkout is refused after the switch, while one-time checkout remains available.
      const refusedSub = await dispatchAction(switchedBindings, 'offer.validate', {
        locale: 'en',
        email: 'new-sub@example.test',
        configuration: oneTimeConfig.id,
        country: 'US',
        subdivisionCode: 'NY',
        termsAccepted: true,
        termsRevision: oneTimeConfig.legal.revision,
        firstName: 'New',
        lastName: 'Buyer',
        phone: '555010101',
        line1: '10 Main St',
        city: 'New York',
        postalCode: '10001',
        acquisitionCapability: 'subscription-acquisition.v1',
        cart: {
          schemaVersion: 1,
          configuration: oneTimeConfig.id,
          mode: 'subscription',
          cadenceDays: 30,
          lines: [{ sku: 'OAK-TEA', quantity: 1 }],
        },
      }, anonContext(oneTimeConfig));
      expect(refusedSub.ok).toBe(false);

      // Worker still schedules renewal and care jobs for existing active agreements.
      const workerJobs = storeWorkerJobs(db.runtimeUrl, oneTimeConfig, publicOrigin);
      expect(workerJobs.map(job => job.name)).toEqual(expect.arrayContaining(['renewal', 'care']));

      // Existing Sub B stays visible in /account self-service and can be cancelled cleanly.
      const { accessToken } = await createPostgresSessionStore(db.owner, false).issuer('customer').issue({
        principalId: subB.principalId,
        email: subB.email,
      });
      const customerContext = () => ({
        config: oneTimeConfig,
        commandKey: randomUUID(),
        actor: {
          customerRef: subB.clientId,
          principalRef: subB.principalId,
          operatorRef: null,
          sessionToken: accessToken,
        },
      }) as never;
      const accountBefore = await dispatchAction(switchedBindings, 'account.read', {}, customerContext());
      expect(accountBefore.ok).toBe(true);
      const listedB = (accountBefore as { value: { renewal: { subscriptions: Array<{ subscriptionId: string; status: string }> } } })
        .value.renewal.subscriptions.find(item => item.subscriptionId === subB.subscriptionId);
      expect(listedB).toMatchObject({ subscriptionId: subB.subscriptionId, status: 'active' });

      const cancelled = await dispatchAction(switchedBindings, 'subscription.command', {
        subscriptionRef: subB.subscriptionId,
        action: 'cancel',
        reason: 'too_much_product',
      }, customerContext());
      expect(cancelled).toMatchObject({ ok: true, value: { outcome: 'applied' } });

      // Existing Sub A renews on schedule at its agreed terms and advances next_cycle_at.
      const capture = memoryCapture();
      const careResult = await runScheduledCare(db.runtimeUrl, oneTimeConfig, { publicOrigin, capture: capture.port });
      expect(careResult).toBeDefined();
      expect((careResult as { kind?: string }).kind).not.toBe('refused');

      const renewAt = new Date(subA.nextCycleAt.getTime() + 60_000).toISOString();
      const renewed = await runScheduledRenewal(db.runtimeUrl, oneTimeConfig, {
        publicOrigin,
        capture: capture.port,
        now: () => renewAt,
      });
      expect(renewed).toMatchObject({
        renewals: [expect.objectContaining({ subscriptionId: subA.subscriptionId, status: 'succeeded' })],
      });
      const renewalOrderA = (await db.owner.query<{ total_amount_minor: number; currency_code: string }>(
        `SELECT o.total_amount_minor::int, o.currency_code
         FROM public.subscription_renewal_operations op
         JOIN public.commerce_orders o ON o.renewal_operation_id = op.id
         WHERE op.subscription_id = $1`,
        [subA.subscriptionId],
      )).rows[0]!;
      expect(renewalOrderA).toEqual({
        total_amount_minor: agreedTermA.unit_amount_minor,
        currency_code: initialConfig.market.currency,
      });

      // Another restart preserves both agreements (Sub A active with advanced next_cycle_at, Sub B cancelled).
      await db.seed(oneTimeConfig);
      const persisted = (await db.owner.query<{ id: string; status: string; next_cycle_at: Date }>(
        'SELECT id, status, next_cycle_at FROM public.subscriptions WHERE id = ANY($1::uuid[])',
        [[subA.subscriptionId, subB.subscriptionId]],
      )).rows;
      const afterA = persisted.find(row => row.id === subA.subscriptionId)!;
      const afterB = persisted.find(row => row.id === subB.subscriptionId)!;
      expect(afterA.status).toBe('active');
      expect(afterA.next_cycle_at.getTime()).toBeGreaterThan(subA.nextCycleAt.getTime());
      expect(afterB.status).toBe('cancelled');
    } finally {
      await switchedBindings.close();
    }
  } finally {
    await db.close();
  }
}, 60_000);

it('refuses unbound external payment and tax providers with zero vendor calls and never falls back locally', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const externalTaxProvider = `${referenceCardProvider}-tax`;
  try {
    // 1. Unbound external card payments: checkout/payment actions refuse with 503 and zero I/O.
    const externalPaymentConfig = await checkedConfig(baseBrief({
      store: { id: 'unbound-pay', mode: 'test_store' },
      products: [{
        slug: 'pay-item', sku: 'PAY-01', name: 'Pay Item', description: 'Pay item.',
        details: 'Details.', contents: '1 unit', price: '40.00', subscribable: false, stock: 10, netWeightG: 100,
      }],
      plans: undefined,
      providers: { payments: referenceCardProvider, email: 'capture', tax: 'none', shipping: 'manual' },
    }), '0000000000000003');
    expect(resolveProviderBindingStatus(externalPaymentConfig).payments).toEqual({
      requested: referenceCardProvider,
      bound: false,
      boundKind: null,
      localDefault: false,
    });
    const payDb = await createStoreDatabase(externalPaymentConfig);
    try {
    const payBindings = await composeNativeBindings(payDb.runtimeUrl, createOriginPolicy(externalPaymentConfig, 4319), externalPaymentConfig, acceptanceKey);
    try {
      expect(payBindings.sandboxPayments).toBe(false);
      const input = {
        locale: 'en',
        email: 'buyer@unbound-pay.example',
        configuration: externalPaymentConfig.id,
        country: 'US',
        subdivisionCode: 'NY',
        termsAccepted: true,
        termsRevision: externalPaymentConfig.legal.revision,
        firstName: 'Example',
        lastName: 'Buyer',
        phone: '555010100',
        line1: '10 Main St',
        city: 'New York',
        postalCode: '10001',
        acquisitionCapability: 'subscription-acquisition.v1',
        cart: { schemaVersion: 1, configuration: externalPaymentConfig.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: 'PAY-01', quantity: 1 }] },
      };
      const quote = await dispatchAction(payBindings, 'offer.validate', input, anonContext(externalPaymentConfig));
      expect(quote.ok).toBe(true);
      const qv = (quote as { value: { expectedTotal: unknown; quoteAcceptance?: string } }).value;
      expect(await dispatchAction(payBindings, 'checkout.create', {
        ...input, expectedTotal: qv.expectedTotal, ...(qv.quoteAcceptance ? { quoteAcceptance: qv.quoteAcceptance } : {}),
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'payment.simulate', {
        orderRef: randomUUID(), token: 'unused', outcome: 'captured',
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'checkout.inlineRetry', {
        orderRef: randomUUID(),
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'checkout.tokenPay', {
        token: 'unused',
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'payment.recover', {
        token: 'rcv_' + 'a'.repeat(43),
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'checkout.recoveryStart', {
        orderRef: randomUUID(),
      }, {
        config: externalPaymentConfig,
        commandKey: randomUUID(),
        actor: { customerRef: randomUUID(), principalRef: randomUUID(), operatorRef: null },
      } as never)).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'checkout.recoverySimulate', {
        orderRef: randomUUID(), outcome: 'captured',
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'checkout.payment', {
        orderRef: randomUUID(),
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await dispatchAction(payBindings, 'checkout.paymentSimulate', {
        orderRef: randomUUID(), outcome: 'captured',
      }, anonContext(externalPaymentConfig))).toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      expect(await payBindings.actions['checkout.recovery']!({ action: 'pay', token: 'unused' }, anonContext(externalPaymentConfig)))
        .toMatchObject({ ok: false, code: 'starter_payment_provider_unbound', status: 503 });
      // Scheduled renewal refuses with zero DB/network I/O (never falling back to sandbox.paymentRails).
      const payRenewal = await runScheduledRenewal('postgresql://starter_runtime@127.0.0.1:1/unreachable', {
        ...externalPaymentConfig,
        renewal: { ...externalPaymentConfig.renewal, enabled: true },
      }, { publicOrigin, capture: memoryCapture().port });
      expect(payRenewal).toMatchObject({ kind: 'refused', code: 'starter_payment_provider_unbound' });
      expect((await payDb.owner.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0].n).toBe(0);
    } finally {
      await payBindings.close();
    }

    // 2. Unbound external tax provider: refuses with 503 and zero DB/vendor I/O, never substituting the local test tax table.
    const externalTaxConfig = await checkedConfig(baseBrief({
      store: { id: 'unbound-tax', mode: 'test_store' },
      market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
      tax: { mode: 'not_calculated_test_only' },
      products: [{
        slug: 'tax-item', sku: 'TAX-01', name: 'Tax Item', description: 'Tax item.',
        details: 'Details.', contents: '1 unit', price: '40.00', subscribable: false, stock: 10, netWeightG: 100,
      }],
      plans: undefined,
      providers: { payments: 'simulator', email: 'capture', tax: externalTaxProvider, shipping: 'manual' },
    }), '0000000000000004');
    expect(usesExplicitLocalTestTaxTable(externalTaxConfig)).toBe(false);
    expect(resolveProviderBindingStatus(externalTaxConfig).tax).toEqual({
      requested: externalTaxProvider,
      bound: false,
      boundKind: null,
      localDefault: false,
    });
    const taxBindings = await composeNativeBindings(payDb.runtimeUrl, createOriginPolicy(externalTaxConfig, 4319), externalTaxConfig, acceptanceKey);
    try {
      const resolveCatalogueSpy = vi.fn(() => { throw new Error('unexpected_catalogue_query'); });
      const guardedTaxBindings: ApplicationBindings = { ...taxBindings, resolveCatalogue: resolveCatalogueSpy };
      const input = {
        locale: 'en',
        email: 'buyer@unbound-tax.example',
        configuration: externalTaxConfig.id,
        country: 'US',
        subdivisionCode: 'NY',
        termsAccepted: true,
        termsRevision: externalTaxConfig.legal.revision,
        firstName: 'Example',
        lastName: 'Buyer',
        phone: '555010100',
        line1: '100 Market Street',
        city: 'New York',
        postalCode: '10001',
        acquisitionCapability: 'subscription-acquisition.v1',
        cart: { schemaVersion: 1, configuration: externalTaxConfig.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: 'UNKNOWN-SKU', quantity: 1 }] },
      };
      expect(await dispatchAction(guardedTaxBindings, 'offer.validate', input, anonContext(externalTaxConfig)))
        .toMatchObject({ ok: false, code: 'starter_tax_provider_unbound', status: 503 });
      expect(await dispatchAction(guardedTaxBindings, 'checkout.create', input, anonContext(externalTaxConfig)))
        .toMatchObject({ ok: false, code: 'starter_tax_provider_unbound', status: 503 });
      expect(resolveCatalogueSpy).not.toHaveBeenCalled();
      // Scheduled renewal and scheduled tax posting refuse with zero DB/network I/O.
      expect(await runScheduledRenewal('postgresql://starter_runtime@127.0.0.1:1/unreachable', {
        ...externalTaxConfig,
        renewal: { ...externalTaxConfig.renewal, enabled: true },
      }, { publicOrigin, capture: memoryCapture().port })).toMatchObject({ kind: 'refused', code: 'starter_tax_provider_unbound' });
      expect(await runScheduledTaxPosting('postgresql://starter_runtime@127.0.0.1:1/unreachable', externalTaxConfig))
        .toMatchObject({ kind: 'refused', code: 'starter_tax_provider_unbound' });
      expect((await payDb.owner.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0].n).toBe(0);
    } finally {
      await taxBindings.close();
    }
    } finally {
      await payDb.close();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
}, 60_000);

it('boots an all-zero-stock brief cleanly, refuses checkout until operator.stockCount replenishes, then allows purchase', async () => {
  const emptyStockConfig = await checkedConfig(baseBrief({
    store: { id: 'empty-stock', mode: 'test_store' },
    products: [{
      slug: 'empty-jar', sku: 'EMPTY-01', name: 'Empty Jar', description: 'Empty jar.',
      details: 'Details.', contents: '1 unit', price: '40.00', subscribable: false, stock: 0, netWeightG: 100,
    }],
    plans: undefined,
  }), '0000000000000005');
  const db = await createStoreDatabase(emptyStockConfig);
  const bindings = await composeNativeBindings(db.runtimeUrl, createOriginPolicy(emptyStockConfig, 4319), emptyStockConfig, acceptanceKey);
  try {
    const input = {
      locale: 'en',
      email: 'shopper@empty-stock.example',
      configuration: emptyStockConfig.id,
      country: 'US',
      subdivisionCode: 'NY',
      termsAccepted: true,
      termsRevision: emptyStockConfig.legal.revision,
      firstName: 'Example',
      lastName: 'Buyer',
      phone: '555010100',
      line1: '10 Main St',
      city: 'New York',
      postalCode: '10001',
      acquisitionCapability: 'subscription-acquisition.v1',
      cart: { schemaVersion: 1, configuration: emptyStockConfig.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: 'EMPTY-01', quantity: 1 }] },
    };
    const quoteBefore = await dispatchAction(bindings, 'offer.validate', input, anonContext(emptyStockConfig));
    if (quoteBefore.ok) {
      const qv = quoteBefore.value as { expectedTotal: unknown; quoteAcceptance?: string };
      const checkoutBefore = await dispatchAction(bindings, 'checkout.create', {
        ...input, expectedTotal: qv.expectedTotal, ...(qv.quoteAcceptance ? { quoteAcceptance: qv.quoteAcceptance } : {}),
      }, anonContext(emptyStockConfig));
      expect(checkoutBefore.ok).toBe(false);
    } else {
      expect(quoteBefore.ok).toBe(false);
    }
    expect((await db.owner.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0].n).toBe(0);

    // Authorize an operator and replenish stock via operator.stockCount.
    const operators = createPostgresOperatorIdentityStore({ connectionString: db.runtimeUrl });
    let principalId: string;
    try {
      principalId = (await operators.bootstrapFirstAdministrator({ email: 'ops@empty-stock.example' })).principalId;
    } finally {
      await operators.close();
    }
    await db.owner.query(
      `INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
       VALUES ($1, 'admin', 'active', 'invitation', now())`,
      [principalId],
    );
    await db.owner.query("UPDATE public.identity_operator_invitations SET phase = 'accepted', accepted_at = now() WHERE principal_id = $1", [principalId]);
    await db.owner.query(operatorRosterSql.replace(":'email'", '$1'), ['ops@empty-stock.example']);
    const { accessToken } = await createPostgresSessionStore(db.owner, false).issuer('operator').issue({
      principalId, email: 'ops@empty-stock.example', role: 'admin',
    });
    expect(await dispatchAction(bindings, 'operator.stockCount', { sku: 'EMPTY-01', quantity: 5 }, {
      config: emptyStockConfig,
      commandKey: randomUUID(),
      actor: { operatorRef: principalId, customerRef: null, sessionToken: accessToken },
    } as never)).toMatchObject({ ok: true });

    const bought = await buyCart(bindings, emptyStockConfig, { sku: 'EMPTY-01', mode: 'one_time' });
    expect((await db.owner.query('SELECT status FROM public.commerce_orders WHERE id = $1', [bought.orderRef])).rows[0].status).toBe('paid');
  } finally {
    await bindings.close();
    await db.close();
  }
}, 60_000);

it('never grants operator access from brief.operator alone and never restores a revoked operator on reapply', async () => {
  const operatorEmail = 'owner@northleaf.example';
  const config = await checkedConfig(baseBrief({
    store: { id: 'operator-safe', mode: 'test_store' },
    products: [{
      slug: 'safe-item', sku: 'SAFE-01', name: 'Safe Item', description: 'Safe item.',
      details: 'Details.', contents: '1 unit', price: '25.00', subscribable: false, stock: 5, netWeightG: 100,
    }],
    plans: undefined,
    operator: { email: operatorEmail },
  }), '0000000000000006');
  expect(config.intendedOperatorEmail).toBe(operatorEmail);

  const db = await createStoreDatabase(config);
  const bindings = await composeNativeBindings(db.runtimeUrl, createOriginPolicy(config, 4319), config, acceptanceKey);
  try {
    // Installing and starting from a brief with operator.email creates zero operators.
    for (const table of ['platform_human_principals', 'platform_human_memberships', 'commerce_operators', 'platform_communication_operators']) {
      expect((await db.owner.query(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0].n, table).toBe(0);
    }

    // Explicit bootstrap + accepted membership + roster assignment is idempotent.
    const operators = createPostgresOperatorIdentityStore({ connectionString: db.runtimeUrl });
    let principalId: string;
    try {
      principalId = (await operators.bootstrapFirstAdministrator({ email: operatorEmail })).principalId;
    } finally {
      await operators.close();
    }
    await db.owner.query(
      `INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
       VALUES ($1, 'admin', 'active', 'invitation', now())`,
      [principalId],
    );
    await db.owner.query("UPDATE public.identity_operator_invitations SET phase = 'accepted', accepted_at = now() WHERE principal_id = $1", [principalId]);
    expect((await db.owner.query(operatorRosterSql.replace(":'email'", '$1'), [operatorEmail])).rows[0].count).toBe('1');
    expect((await db.owner.query(operatorRosterSql.replace(":'email'", '$1'), [operatorEmail])).rows[0].count).toBe('1');
    expect((await db.owner.query('SELECT count(*)::int AS n FROM public.commerce_operators')).rows[0].n).toBe(1);
    expect((await db.owner.query('SELECT count(*)::int AS n FROM public.platform_communication_operators WHERE active = true')).rows[0].n).toBe(1);

    // Revoking the operator membership via the sanctioned lifecycle store must not be undone by reapplying seed, bootstrap, or roster SQL.
    const backupAdminId = randomUUID();
    await db.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [backupAdminId, 'backup-admin@northleaf.example']);
    await db.owner.query(
      `INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
       VALUES ($1, 'admin', 'active', 'legacy', now())`,
      [backupAdminId],
    );
    const invitations = createDirectOperatorInvitationStore({ connectionString: 'injected' }, { poolFactory: () => db.owner });
    await invitations.remove({ actorPrincipalId: backupAdminId, targetPrincipalId: principalId });
    await db.owner.query('UPDATE public.platform_communication_operators SET active = false WHERE principal_id = $1', [principalId]);

    await db.seed(config);
    const repeatOperators = createPostgresOperatorIdentityStore({ connectionString: db.runtimeUrl });
    try {
      await expect(repeatOperators.bootstrapFirstAdministrator({ email: operatorEmail })).rejects.toThrow('OPERATOR_BOOTSTRAP_ALREADY_INITIALIZED');
    } finally {
      await repeatOperators.close();
    }
    expect((await db.owner.query(operatorRosterSql.replace(":'email'", '$1'), [operatorEmail])).rows[0].count).toBe('0');

    expect((await db.owner.query('SELECT membership_state FROM public.platform_human_memberships WHERE principal_id = $1', [principalId])).rows)
      .toEqual([{ membership_state: 'revoked' }]);
    expect((await db.owner.query('SELECT active FROM public.platform_communication_operators WHERE principal_id = $1', [principalId])).rows)
      .toEqual([{ active: false }]);

    // Legitimate re-invitation of a previously revoked admin is admitted by operatorRosterSql (invited_at > membership_revoked_at).
    const reissued = await invitations.issue({
      actorPrincipalId: backupAdminId,
      targetPrincipalId: principalId,
      email: operatorEmail,
      role: 'admin',
      ttlSeconds: 300,
    });
    expect(reissued).toMatchObject({ code: 'INVITATION_REISSUED' });
    expect((await db.owner.query(operatorRosterSql.replace(":'email'", '$1'), [operatorEmail])).rows[0].count).toBe('1');
  } finally {
    await bindings.close();
    await db.close();
  }
}, 60_000);

it('enforces repo vs database policyAuthority across CLI settings apply, restart preservation, and runtime readback for all 7 installed settings', async () => {
  const execFileAsync = promisify(execFile);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const openlupBin = resolve(repoRoot, 'packages/platform/src/lifecycle/openlup.mjs');
  const starterSettingsApp = resolve(repoRoot, 'examples/neutral-store/owned/settings-host.ts');
  const runOpenlup = async (args: readonly string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [openlupBin, ...args], {
        cwd: repoRoot, maxBuffer: 8 * 1024 * 1024,
      });
      return { exitCode: 0, stdout, stderr };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
  };

  // 1. Default policyAuthority ('repo') achieves clean diff parity across all 7 installed settings,
  // refuses direct database settings apply via --app, and restores manual DB edits on restart.
  const repoConfig = structuredClone(selectConfiguration('supplements'));
  const repoDb = await createStoreDatabase(repoConfig);
  const repoOwnerUrl = dbUrl(repoDb.database, 'postgres');
  const scratchDir = mkdtempSync(join(tmpdir(), 'openlup-policy-authority-'));
  try {
    const diffRes = await runOpenlup([
      'settings', 'diff', '--app', starterSettingsApp, '--configuration', 'supplements', '--database-url', repoOwnerUrl, '--json',
    ]);
    const diffBody = JSON.parse(diffRes.stdout) as { rows: Array<{ key: string; status: string }> };
    for (const key of [
      'inventory_renewal_protection', 'checkout_recovery_reminders', 'subscription_minimum_base_units',
      'subscription_sized_intro_phase', 'subscriptions.rescheduleTimeZone', 'subscriptions.retrySchedule', 'commerce.returnReasons',
    ]) {
      expect(diffBody.rows.find(row => row.key === key)?.status, key).toBe('in-sync');
    }

    const repoRefused = await runOpenlup([
      'settings', 'apply', 'subscription_minimum_base_units', '--value', '4',
      '--app', starterSettingsApp, '--configuration', 'supplements', '--database-url', repoOwnerUrl, '--json',
    ]);
    expect(repoRefused.exitCode).toBe(1);
    expect(JSON.parse(repoRefused.stdout).refusal).toMatchObject({
      code: 'commerce_setting_apply_unsupported',
      path: ['policyAuthority'],
    });
    expect((await repoDb.owner.query("SELECT value_text FROM public.commerce_settings WHERE key='subscription_minimum_base_units'")).rows[0]?.value_text)
      .toBe('6');

    await repoDb.owner.query("UPDATE public.commerce_settings SET value_text='4' WHERE key='subscription_minimum_base_units'");
    await repoDb.seed(repoConfig);
    expect((await repoDb.owner.query("SELECT value_text FROM public.commerce_settings WHERE key='subscription_minimum_base_units'")).rows[0]?.value_text)
      .toBe('6');

    // 2. Under policyAuthority: 'database', an atomic batch settings apply succeeds for all 7 installed settings,
    // re-running install/restart preserves ALL 7 with zero overwrites, and runtime honors all 7 DB values.
    const dbConfig: StoreConfig = { ...structuredClone(repoConfig), policyAuthority: 'database' };
    const updates: Record<string, unknown> = {
      inventory_renewal_protection: { revision: 'db-prot-2', renewalProtectionDays: 21 },
      checkout_recovery_reminders: {
        revision: 'db-rem-2',
        abandonedCart: [{ stage: 'first', afterHours: 2 }, { stage: 'gentle', afterHours: 24 }, { stage: 'last', afterHours: 72 }],
        checkoutRecovery: [{ stage: 'first', afterHours: 2 }, { stage: 'last', afterHours: 18 }],
      },
      subscription_minimum_base_units: 4,
      subscription_sized_intro_phase: { fixedThroughCycle: 1, graduationCycle: 2 },
      'subscriptions.rescheduleTimeZone': { revision: 'db-tz-2', timeZone: 'America/New_York' },
      'subscriptions.retrySchedule': { revision: 'db-retry-2', backoffHours: [12, 36, 72] },
      'commerce.returnReasons': { revision: 'db-ret-2', reasons: ['damaged', 'wrong_item'] },
    };
    const dbAppPath = join(scratchDir, 'db-settings-host.mjs');
    writeFileSync(dbAppPath, [
      `import { createSettingsBindings as base } from ${JSON.stringify(pathToFileURL(starterSettingsApp).href)};`,
      `const updates = ${JSON.stringify(updates)};`,
      'export function createSettingsBindings(input) {',
      '  const bindings = base(input);',
      '  if ("configurationIds" in bindings) return bindings;',
      '  const entries = { ...bindings.file.entries };',
      '  for (const [key, value] of Object.entries(updates)) entries[key] = { ...entries[key], value };',
      '  return { ...bindings, policyAuthority: "database", file: { ...bindings.file, entries } };',
      '}',
    ].join('\n'));

    const applied = await runOpenlup([
      'settings', 'apply',
      '--app', dbAppPath, '--configuration', 'supplements', '--database-url', repoOwnerUrl, '--json',
    ]);
    expect(applied.exitCode, `${applied.stdout} ${applied.stderr}`).toBe(0);
    expect((JSON.parse(applied.stdout) as { results: unknown[] }).results).toHaveLength(7);

    // Re-running install under policyAuthority: 'database' MUST preserve ALL 7 settings untouched.
    await repoDb.seed(dbConfig);
    const stored = new Map((await repoDb.owner.query<{ key: string; value_text: string }>(
      `SELECT key, value_text FROM public.commerce_settings
        WHERE key = ANY($1::text[])`,
      [[
        'inventory_renewal_protection', 'checkout_recovery_reminders', 'subscription_minimum_base_units',
        'subscription_sized_intro_phase', 'subscription_reschedule_timezone', 'subscription_retry_schedule', 'commerce_return_reasons',
      ]],
    )).rows.map(row => [row.key, row.value_text]));

    expect(JSON.parse(stored.get('inventory_renewal_protection')!)).toEqual({ revision: 'db-prot-2', renewalProtectionDays: 21 });
    expect(JSON.parse(stored.get('checkout_recovery_reminders')!)).toEqual({
      revision: 'db-rem-2',
      abandonedCart: [{ stage: 'first', afterHours: 2 }, { stage: 'gentle', afterHours: 24 }, { stage: 'last', afterHours: 72 }],
      checkoutRecovery: [{ stage: 'first', afterHours: 2 }, { stage: 'last', afterHours: 18 }],
    });
    expect(stored.get('subscription_minimum_base_units')).toBe('4');
    expect(JSON.parse(stored.get('subscription_sized_intro_phase')!)).toEqual({ fixedThroughCycle: 1, graduationCycle: 2 });
    expect(JSON.parse(stored.get('subscription_reschedule_timezone')!)).toEqual({ revision: 'db-tz-2', timeZone: 'America/New_York' });
    expect(JSON.parse(stored.get('subscription_retry_schedule')!)).toEqual({ revision: 'db-retry-2', backoffHours: [12, 36, 72] });
    expect(JSON.parse(stored.get('commerce_return_reasons')!)).toEqual({ revision: 'db-ret-2', reasons: ['damaged', 'wrong_item'] });

    // Runtime readback proof for all 7 settings under policyAuthority: 'database':
    // 1. inventory_renewal_protection
    expect(await readRenewalStockProtectionPolicy(repoDb.runtime)).toEqual({ revision: 'db-prot-2', renewalProtectionDays: 21 });
    // 2. checkout_recovery_reminders
    const reminders = await reminderCapabilities(repoDb.runtime, dbConfig, checkoutWavePolicy);
    expect(reminders.revision).toBe('db-rem-2');
    expect(reminders.pendingPayment.waves.map(w => w.afterHours)).toEqual([2, 18]);
    // 3. subscription_minimum_base_units (classic & sized terms admission honor DB value 4 instead of config 6)
    const sku = dbConfig.offer.products[0]!.sku;
    const variantId = demoIdentifier(dbConfig, 'sku', sku);
    const termsFor = (qty: number) => ({
      subscriptionId: randomUUID(),
      nominalPlanDays: 28,
      cadenceDays: 28,
      base: [{ variantId, sku, qty }],
      addons: [],
    });
    await expect(starterTermsAdmission(repoDb.runtime, dbConfig, 'classic')(termsFor(4))).resolves.toBeUndefined();
    await expect(starterTermsAdmission(repoDb.runtime, dbConfig, 'sized')(termsFor(4))).resolves.toBeUndefined();
    await expect(starterTermsAdmission(repoDb.runtime, dbConfig, 'classic')(termsFor(3))).rejects.toThrow('subscription_reprice_terms_not_admitted');
    await expect(starterTermsAdmission(repoDb.runtime, repoConfig, 'classic')(termsFor(6))).rejects.toThrow('subscription_reprice_terms_not_admitted');
    // 4. subscription_sized_intro_phase
    const sizedPolicy = await resolveSizedPolicy(repoDb.runtime, dbConfig);
    expect(sizedPolicy).toMatchObject({ fixedThroughCycle: 1, graduationCycle: 2, minimumCoreUnits: 4 });
    // 5. subscription_reschedule_timezone
    expect(await readSubscriptionRescheduleTimeZonePolicy(repoDb.runtime)).toEqual({ revision: 'db-tz-2', timeZone: 'America/New_York' });
    expect((await repoDb.owner.query('SELECT public.subscription_reschedule_timezone_read() AS tz')).rows[0]?.tz).toBe('America/New_York');
    // 6. subscription_retry_schedule
    expect(await retryHours(repoDb.runtime, dbConfig)).toEqual([12, 36, 72]);
    expect(await retryHours(repoDb.runtime, repoConfig)).toEqual(repoConfig.renewal.retryBackoffHours);
    // 7. commerce_return_reasons (return.request enforces DB reasons: rejects repo-only 'changed_mind' and admits DB-only 'wrong_item')
    const dbBindings = await composeNativeBindings(repoDb.runtimeUrl, createOriginPolicy(dbConfig, 4319), dbConfig, acceptanceKey);
    try {
      const bought = await buyCart(dbBindings, dbConfig, { sku, mode: 'one_time' });
      const clientRow = (await repoDb.owner.query<{ client_id: string }>('SELECT client_id FROM public.commerce_orders WHERE id = $1', [bought.orderRef])).rows[0]!;
      const itemRow = (await repoDb.owner.query<{ id: string }>('SELECT id FROM public.commerce_order_items WHERE order_id = $1 LIMIT 1', [bought.orderRef])).rows[0]!;
      const customerPrincipalId = randomUUID();
      await repoDb.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [customerPrincipalId, bought.email]);
      await repoDb.owner.query('UPDATE public.clients SET principal_id = $1 WHERE id = $2', [customerPrincipalId, clientRow.client_id]);
      const customerCtx = () => ({
        config: dbConfig,
        commandKey: randomUUID(),
        actor: { customerRef: clientRow.client_id, principalRef: customerPrincipalId, operatorRef: null },
      }) as never;
      const rejectedRepoOnly = await dispatchAction(dbBindings, 'return.request', {
        orderRef: bought.orderRef, reasonCode: 'changed_mind', lines: [{ orderItemId: itemRow.id, quantity: 1 }], customerNote: 'Repo only reason',
      }, customerCtx());
      expect(rejectedRepoOnly).toMatchObject({ ok: false, code: 'starter_input_invalid' });
      const admittedDbOnly = await dispatchAction(dbBindings, 'return.request', {
        orderRef: bought.orderRef, reasonCode: 'wrong_item', lines: [{ orderItemId: itemRow.id, quantity: 1 }], customerNote: 'Database-managed reason',
      }, customerCtx());
      expect(admittedDbOnly).toMatchObject({ ok: true });

      // 8. operator.settingsRead honors DB commerce_return_reasons and fails closed on malformed DB row,
      // and GET /api/config overlays all DB-installed policy values under policyAuthority: 'database'.
      const opPrincipalId = randomUUID();
      await repoDb.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [opPrincipalId, 'settings-op@example.test']);
      await repoDb.owner.query(
        `INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
         VALUES ($1, 'admin', 'active', 'legacy', now())`,
        [opPrincipalId],
      );
      const { accessToken: opToken } = await createPostgresSessionStore(repoDb.owner, false).issuer('operator').issue({
        principalId: opPrincipalId, email: 'settings-op@example.test', role: 'admin',
      });
      const opCtx = () => ({
        config: dbConfig,
        commandKey: randomUUID(),
        actor: { operatorRef: opPrincipalId, customerRef: null, sessionToken: opToken },
      }) as never;
      expect(await dispatchAction(dbBindings, 'operator.settingsRead', {}, opCtx())).toMatchObject({
        ok: true,
        value: { returnReasons: [{ code: 'damaged' }, { code: 'wrong_item' }] },
      });

      // 8b. Direct resolveDatabasePolicyConfig + GET /api/config reflect all 7 DB settings,
      // preserve brief checkoutMinimumBaseUnits parity, and fail closed with 503 on invalid DB rows.
      const resolvedDirect = await resolveDatabasePolicyConfig(repoDb.runtime, dbConfig);
      expect(() => assertConfig(resolvedDirect)).not.toThrow();
      expect(resolvedDirect.subscriptionOffers.classic.minimumBaseUnits).toBe(4);
      expect(resolvedDirect.subscriptionOffers.classic.checkoutMinimumBaseUnits).toBe(1);

      // Brief stores omit checkoutMinimumBaseUnits (defaulting to minimumBaseUnits: 1).
      // Overlaying DB subscription_minimum_base_units = 4 must preserve the 1-unit checkout floor on /api/config
      // so client validateCart matches server offer.validate while subscription editing enforces 4.
      const realBriefDbConfig: StoreConfig = {
        ...await checkedConfig(baseBrief({ store: { id: 'brief-parity', mode: 'test_store' } }), '0000000000000007'),
        policyAuthority: 'database',
      };
      expect(realBriefDbConfig.subscriptionOffers.classic.checkoutMinimumBaseUnits).toBeUndefined();
      expect(realBriefDbConfig.subscriptionOffers.classic.minimumBaseUnits).toBe(1);
      const resolvedBrief = await resolveDatabasePolicyConfig(repoDb.runtime, realBriefDbConfig);
      expect(resolvedBrief.subscriptionOffers.classic.checkoutMinimumBaseUnits).toBe(1);
      expect(resolvedBrief.subscriptionOffers.classic.minimumBaseUnits).toBe(4);
      expect(validateCart(resolvedBrief, {
        schemaVersion: 1, configuration: realBriefDbConfig.id, mode: 'subscription', cadenceDays: 30, lines: [{ sku: 'JAR-01', quantity: 1 }],
      }).ok).toBe(true);

      const briefShapeDbConfig: StoreConfig = structuredClone(dbConfig);
      delete briefShapeDbConfig.subscriptionOffers.classic.checkoutMinimumBaseUnits;
      briefShapeDbConfig.subscriptionOffers.classic.minimumBaseUnits = 1;
      briefShapeDbConfig.subscriptionOffers.sized.minimumBaseUnits = 1;
      briefShapeDbConfig.subscriptionEditing.minimumBaseUnits = 1;
      briefShapeDbConfig.subscriptionEditing.sized.minimumCoreUnits = 1;
      briefShapeDbConfig.subscriptionEditing.sized.offer.minimumBaseUnits = 1;

      const appServer = createApplication(dbBindings, dbConfig, 0, { dataMode: 'database' });
      const briefParityServer = createApplication(dbBindings, briefShapeDbConfig, 0, { dataMode: 'database' });
      try {
        await Promise.all([
          new Promise<void>(resolveListen => appServer.listen(0, '127.0.0.1', () => resolveListen())),
          new Promise<void>(resolveListen => briefParityServer.listen(0, '127.0.0.1', () => resolveListen())),
        ]);
        const port = (appServer.address() as { port: number }).port;
        const briefPort = (briefParityServer.address() as { port: number }).port;
        const configRes = await fetch(`http://127.0.0.1:${port}/api/config`);
        expect(configRes.status).toBe(200);
        const configBody = await configRes.json() as { config: StoreConfig };
        expect(() => assertConfig(configBody.config)).not.toThrow();
        expect(configBody.config.inventory.renewalProtection).toEqual({ revision: 'db-prot-2', renewalProtectionDays: 21 });
        expect(configBody.config.checkoutRecoveryReminders.revision).toBe('db-rem-2');
        expect(configBody.config.subscriptionOffers.classic.minimumBaseUnits).toBe(4);
        expect(configBody.config.subscriptionOffers.sized.minimumBaseUnits).toBe(4);
        expect(configBody.config.subscriptionEditing.sized).toMatchObject({ fixedThroughCycle: 1, graduationCycle: 2, minimumCoreUnits: 4 });
        expect(configBody.config.market.timezone).toBe('America/New_York');
        expect(configBody.config.renewal.retryBackoffHours).toEqual([12, 36, 72]);
        expect(configBody.config.returns.reasons.map(r => r.code)).toEqual(['damaged', 'wrong_item']);

        const briefApiRes = await fetch(`http://127.0.0.1:${briefPort}/api/config`);
        expect(briefApiRes.status).toBe(200);
        const { config: briefApiConfig } = await briefApiRes.json() as { config: StoreConfig };
        expect(briefApiConfig.subscriptionOffers.classic.checkoutMinimumBaseUnits).toBe(1);
        expect(briefApiConfig.subscriptionOffers.classic.minimumBaseUnits).toBe(4);
        const oneUnitSubCart = {
          schemaVersion: 1, configuration: briefShapeDbConfig.id, mode: 'subscription' as const, cadenceDays: 28, lines: [{ sku, quantity: 1 }],
        };
        expect(validateCart(briefApiConfig, oneUnitSubCart).ok).toBe(true);
        const serverValidateOneUnit = await dispatchAction(dbBindings, 'offer.validate', {
          locale: 'en',
          email: 'parity@example.test',
          configuration: briefShapeDbConfig.id,
          country: briefShapeDbConfig.market.country,
          termsAccepted: true,
          termsRevision: briefShapeDbConfig.legal.revision,
          firstName: 'Example',
          lastName: 'Buyer',
          phone: '555010100',
          line1: '10 Main St',
          city: 'Example City',
          postalCode: '10001',
          acquisitionCapability: 'subscription-acquisition.v1',
          cart: oneUnitSubCart,
        }, anonContext(briefShapeDbConfig));
        expect(serverValidateOneUnit).toMatchObject({ ok: true });
        await expect(starterTermsAdmission(repoDb.runtime, briefShapeDbConfig, 'classic')(termsFor(3)))
          .rejects.toThrow('subscription_reprice_terms_not_admitted');
        await expect(starterTermsAdmission(repoDb.runtime, briefShapeDbConfig, 'classic')(termsFor(4)))
          .resolves.toBeUndefined();

        // Cross-field StoreConfig invariant violation (minimumBaseUnits 2000 > maximumUnits 1782) must fail closed with 503.
        const savedMinUnits = stored.get('subscription_minimum_base_units')!;
        await repoDb.owner.query("UPDATE public.commerce_settings SET value_text='2000' WHERE key='subscription_minimum_base_units'");
        try {
          await expect(resolveDatabasePolicyConfig(repoDb.runtime, dbConfig)).rejects.toThrow();
          const invalidMinConfigRes = await fetch(`http://127.0.0.1:${port}/api/config`);
          expect(invalidMinConfigRes.status).toBe(503);
          expect(await invalidMinConfigRes.json()).toEqual({ ok: false, code: 'starter_configuration_unavailable' });
        } finally {
          await repoDb.owner.query("UPDATE public.commerce_settings SET value_text=$1 WHERE key='subscription_minimum_base_units'", [savedMinUnits]);
        }

        const savedReturnReasons = stored.get('commerce_return_reasons')!;
        await repoDb.owner.query("UPDATE public.commerce_settings SET value_text='{not-json' WHERE key='commerce_return_reasons'");
        try {
          await expect(resolveDatabasePolicyConfig(repoDb.runtime, dbConfig)).rejects.toThrow();
          expect(await dispatchAction(dbBindings, 'operator.settingsRead', {}, opCtx()))
            .toMatchObject({ ok: false, code: 'starter_return_unavailable' });
          const brokenConfigRes = await fetch(`http://127.0.0.1:${port}/api/config`);
          expect(brokenConfigRes.status).toBe(503);
          expect(await brokenConfigRes.json()).toEqual({ ok: false, code: 'starter_configuration_unavailable' });
        } finally {
          await repoDb.owner.query("UPDATE public.commerce_settings SET value_text=$1 WHERE key='commerce_return_reasons'", [savedReturnReasons]);
        }
      } finally {
        await Promise.all([
          new Promise<void>(resolveClose => appServer.close(() => resolveClose())),
          new Promise<void>(resolveClose => briefParityServer.close(() => resolveClose())),
        ]);
      }

      // 9. Classic editor stays isolated from missing subscription_sized_intro_phase, and completed-receipt
      // replay stays immune even after subscription_sized_intro_phase and subscription_minimum_base_units are removed.
      const subBuy = await buyCart(dbBindings, dbConfig, { sku, mode: 'subscription' });
      const subRow = (await repoDb.owner.query<{ subscription_id: string; client_id: string }>(
        `SELECT a.subscription_id, s.client_id
         FROM public.subscription_activations a
         JOIN public.subscriptions s ON s.id = a.subscription_id
         WHERE a.order_id = $1`,
        [subBuy.orderRef],
      )).rows[0]!;
      const subPrincipalId = randomUUID();
      await repoDb.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [subPrincipalId, subBuy.email]);
      await repoDb.owner.query('UPDATE public.clients SET principal_id = $1 WHERE id = $2', [subPrincipalId, subRow.client_id]);
      const subCtx = (commandKey = randomUUID()) => ({
        config: dbConfig,
        commandKey,
        actor: { customerRef: subRow.client_id, principalRef: subPrincipalId, operatorRef: null },
      }) as never;

      const classicRequest = { subscriptionId: subRow.subscription_id, planDays: 28, base: [{ variantId, qty: 4 }], addons: [] };
      const previewBefore = await dispatchAction(dbBindings, 'subscription.preview', { request: classicRequest }, subCtx());
      expect(previewBefore).toMatchObject({ ok: true });
      const quoteHash = (previewBefore as { value: { quoteHash: string } }).value.quoteHash;
      const editKey = randomUUID();
      const applyReq = { request: { ...classicRequest, acceptedQuoteHash: quoteHash } };
      const appliedEdit = await dispatchAction(dbBindings, 'subscription.command', applyReq, subCtx(editKey));
      expect(appliedEdit).toMatchObject({ ok: true, value: { status: 'applied' } });

      // Deleting subscription_sized_intro_phase must NOT break classic subscription.catalog or subscription.preview.
      await repoDb.owner.query("DELETE FROM public.commerce_settings WHERE key = 'subscription_sized_intro_phase'");
      expect(await dispatchAction(dbBindings, 'subscription.catalog', { subscriptionRef: subRow.subscription_id, mode: 'classic' }, subCtx()))
        .toMatchObject({ ok: true });
      expect(await dispatchAction(dbBindings, 'subscription.preview', { request: classicRequest }, subCtx()))
        .toMatchObject({ ok: true });

      // Even after deleting subscription_minimum_base_units too, replaying the completed Idempotency-Key receipt succeeds.
      await repoDb.owner.query("DELETE FROM public.commerce_settings WHERE key = 'subscription_minimum_base_units'");
      expect(await dispatchAction(dbBindings, 'subscription.command', applyReq, subCtx(editKey)))
        .toMatchObject({ ok: true, value: { status: 'replayed' } });
    } finally {
      await dbBindings.close();
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
    await repoDb.close();
  }
}, 90_000);

it('issues sandbox invoices from the worker job and binds manual parcel contacts for replacement shipments', async () => {
  const storeConfig = await checkedConfig(baseBrief({
    store: { id: 'sandbox-invoice-replace', mode: 'test_store' },
    products: [{
      slug: 'oak-tea', sku: 'OAK-TEA', name: 'Oak Tea', description: 'Oak tea.',
      details: 'Details.', contents: '100 g', price: '29.00', subscribable: true, stock: 20, netWeightG: 100,
    }],
    providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' },
  }), '0000000000000009');
  expect(storeConfig.documents.sandbox.enabled).toBe(true);

  const db = await createStoreDatabase(storeConfig);
  const bindings = await composeNativeBindings(db.runtimeUrl, createOriginPolicy(storeConfig, 4319), storeConfig, acceptanceKey);
  try {
    // 1. Real paid storefront order starts with an owed invoice duty and no downloadable document.
    const paid = await buyCart(bindings, storeConfig, { sku: 'OAK-TEA', mode: 'one_time' });
    const orderOwner = (await db.owner.query<{ client_id: string }>(
      'SELECT client_id FROM public.commerce_orders WHERE id = $1::uuid', [paid.orderRef],
    )).rows[0]!;
    const buyerPrincipal = randomUUID();
    await db.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [buyerPrincipal, paid.email]);
    await db.owner.query('UPDATE public.clients SET principal_id = $1 WHERE id = $2', [buyerPrincipal, orderOwner.client_id]);
    const customerCtx = () => ({
      config: storeConfig,
      commandKey: randomUUID(),
      actor: { customerRef: orderOwner.client_id, principalRef: buyerPrincipal, operatorRef: null },
    }) as never;

    const dutiesBefore = (await db.owner.query<{ status: string; document_id: string | null }>(
      'SELECT status, document_id FROM public.invoicing_duties WHERE order_id = $1::uuid', [paid.orderRef],
    )).rows;
    expect(dutiesBefore).toEqual([{ status: 'owed', document_id: null }]);
    expect(await dispatchAction(bindings, 'account.invoice', { orderRef: paid.orderRef }, customerCtx()))
      .toMatchObject({ ok: true, value: { documents: [] } });

    // Running the worker's invoices job under starter_runtime issues the sandbox PDF so account.invoice downloads it.
    const jobs = storeWorkerJobs(db.runtimeUrl, storeConfig, publicOrigin);
    const invoiceJob = jobs.find(job => job.name === 'invoices');
    expect(invoiceJob).toBeDefined();
    expect(await invoiceJob!.run()).toMatchObject({ failures: 0, updated: 1, ok: true });
    expect(await invoiceJob!.run()).toMatchObject({ checked: 0, updated: 0, failures: 0, ok: true });

    const history = await dispatchAction(bindings, 'account.invoice', { orderRef: paid.orderRef }, customerCtx());
    expect(history).toMatchObject({ ok: true, value: { documents: [expect.objectContaining({ status: 'issued' })] } });
    const documentRef = (history as { value: { documents: Array<{ documentRef: string }> } }).value.documents[0]!.documentRef;
    const download = await dispatchAction(bindings, 'account.invoice', { orderRef: paid.orderRef, documentRef }, customerCtx());
    expect(download).toMatchObject({ ok: true, value: { contentType: 'application/pdf' } });
    const pdfBytes = Buffer.from((download as { value: { base64: string } }).value.base64, 'base64');
    expect(pdfBytes.subarray(0, 8).toString('utf8')).toBe('%PDF-1.4');

    // Negative controls: disabled sandbox omits the job, and a mounted external provider skips sandbox issuance.
    const disabledConfig = structuredClone(storeConfig);
    disabledConfig.documents.sandbox.enabled = false;
    expect(storeWorkerJobs(db.runtimeUrl, disabledConfig, publicOrigin).some(job => job.name === 'invoices')).toBe(false);

    const secondPaid = await buyCart(bindings, storeConfig, { sku: 'OAK-TEA', mode: 'one_time' });
    expect(await runSandboxInvoices(db.runtimeUrl, storeConfig, { hasExternalProvider: async () => true }))
      .toEqual({ kind: 'skipped', reason: 'external_provider_mounted' });
    expect((await db.owner.query<{ status: string; document_id: string | null }>(
      'SELECT status, document_id FROM public.invoicing_duties WHERE order_id = $1::uuid', [secondPaid.orderRef],
    )).rows).toEqual([{ status: 'owed', document_id: null }]);

    // 2. Manual parcel preparation freezes a replacement-compatible contact without any manual SQL fixture.
    await db.owner.query("INSERT INTO public.fulfillment_ports(port_key, provider_type, routable) VALUES ('starter-manual', 'manual', true) ON CONFLICT DO NOTHING");
    const operatorRef = randomUUID();
    await db.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [operatorRef, 'ops-parcel@example.test']);
    await db.owner.query(`INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
      VALUES ($1, 'admin', 'active', 'legacy', now())`, [operatorRef]);
    await db.owner.query("INSERT INTO public.commerce_operators(id, label) VALUES ($1, 'Operator')", [operatorRef]);
    const { accessToken: opToken } = await createPostgresSessionStore(db.owner, false).issuer('operator').issue({
      principalId: operatorRef, email: 'ops-parcel@example.test', role: 'admin',
    });
    const opCtx = (commandKey = randomUUID()) => ({
      config: storeConfig,
      commandKey,
      actor: { customerRef: null, principalRef: null, operatorRef, sessionToken: opToken },
    }) as never;

    const prepareKey = randomUUID();
    const prepared = await dispatchAction(bindings, 'operator.prepareShipment', { orderRef: paid.orderRef, confirmed: true }, opCtx(prepareKey));
    expect(prepared).toMatchObject({ ok: true, replayed: false, value: { orderId: paid.orderRef, status: 'created' } });
    const shipmentRef = (prepared as { value: { fulfillmentOrderId: string } }).value.fulfillmentOrderId;
    expect(await dispatchAction(bindings, 'operator.prepareShipment', { orderRef: paid.orderRef, confirmed: true }, opCtx(prepareKey)))
      .toMatchObject({ ok: true, replayed: true, value: { fulfillmentOrderId: shipmentRef } });

    // Regression: replaying Order A's commandKey against foreign Order B returns Order A's replay without mutating Order B.
    const foreignReplay = await dispatchAction(bindings, 'operator.prepareShipment', { orderRef: secondPaid.orderRef, confirmed: true }, opCtx(prepareKey));
    expect(foreignReplay).toMatchObject({ ok: true, replayed: true, value: { fulfillmentOrderId: shipmentRef, orderId: paid.orderRef } });
    const secondMeta = (await db.owner.query<{ selected_delivery: unknown }>(
      "SELECT metadata->'selectedDelivery' AS selected_delivery FROM public.commerce_orders WHERE id = $1::uuid",
      [secondPaid.orderRef],
    )).rows[0]!;
    expect(secondMeta.selected_delivery).toBeNull();

    expect(await dispatchAction(bindings, 'operator.label', {
      shipmentRef, providerKind: 'manual', providerTrackingId: 'TRK-MANUAL-1', confirmed: true,
    }, opCtx())).toMatchObject({ ok: true });
    expect(await dispatchAction(bindings, 'operator.handoff', { shipmentRef, confirmed: true }, opCtx()))
      .toMatchObject({ ok: true, value: { status: 'handed_over' } });
    expect(await dispatchAction(bindings, 'operator.delivery', {
      shipmentRef, status: 'exception', rawEvent: { code: 'lost_in_transit' }, confirmed: true,
    }, opCtx())).toMatchObject({ ok: true });

    // Negative control: an active non-exception hold still blocks replacement.
    const held = await dispatchAction(bindings, 'operator.hold', { orderRef: paid.orderRef, reason: 'manual_support', note: 'Review' }, opCtx());
    expect(held).toMatchObject({ ok: true });
    expect(await dispatchAction(bindings, 'operator.replacement', {
      orderRef: paid.orderRef, expectedShipmentRef: shipmentRef, reason: 'lost', confirmed: true,
    }, opCtx())).toMatchObject({ ok: false });
    const holdRef = (held as { value: { hold: { id: string } } }).value.hold.id;
    expect(await dispatchAction(bindings, 'operator.release', { holdRef, note: 'Cleared' }, opCtx())).toMatchObject({ ok: true });

    // Positive proof: replacement succeeds seamlessly with sequence_no = 1 and committed stock reservation.
    const replaced = await dispatchAction(bindings, 'operator.replacement', {
      orderRef: paid.orderRef, expectedShipmentRef: shipmentRef, reason: 'lost', confirmed: true,
    }, opCtx());
    expect(replaced).toMatchObject({
      ok: true,
      value: { replacement: { orderId: paid.orderRef, replacesFulfillmentOrderId: shipmentRef, sequenceNo: 1, status: 'created' } },
    });
    const replacementId = (replaced as { value: { replacement: { fulfillmentOrderId: string } } }).value.replacement.fulfillmentOrderId;
    const replacementRow = (await db.owner.query<{ sequence_no: number; replaces_shipment_id: string; reserved_qty: number }>(
      `SELECT s.sequence_no, s.replaces_shipment_id,
        coalesce(sum(r.quantity) FILTER (WHERE ir.status = 'committed'), 0)::int AS reserved_qty
       FROM public.fulfillment_shipments s
       LEFT JOIN public.fulfillment_parcel_lines l ON l.shipment_id = s.id
       LEFT JOIN public.fulfillment_parcel_line_reservations r ON r.line_id = l.id
       LEFT JOIN public.fulfillment_inventory_reservations ir ON ir.id = r.reservation_id
       WHERE s.id = $1::uuid GROUP BY s.id`, [replacementId],
    )).rows[0]!;
    expect(replacementRow).toEqual({ sequence_no: 1, replaces_shipment_id: shipmentRef, reserved_qty: 1 });

    // Negative control: an existing external selectedDelivery binding is never overwritten by manual parcel preparation.
    await db.owner.query(
      `UPDATE public.commerce_orders SET metadata = metadata || jsonb_build_object('selectedDelivery', $2::jsonb) WHERE id = $1::uuid`,
      [secondPaid.orderRef, JSON.stringify({ providerKind: 'external-3pl', carrierKind: '3pl', service: 'express', deliveryKind: 'courier' })],
    );
    const externalPrepared = await dispatchAction(bindings, 'operator.prepareShipment', { orderRef: secondPaid.orderRef, confirmed: true }, opCtx());
    expect(externalPrepared).toMatchObject({ ok: true });
    expect(await dispatchAction(bindings, 'operator.replacement', {
      orderRef: secondPaid.orderRef,
      expectedShipmentRef: (externalPrepared as { value: { fulfillmentOrderId: string } }).value.fulfillmentOrderId,
      reason: 'lost', confirmed: true,
    }, opCtx())).toMatchObject({ ok: false, code: 'starter_fulfillment_provider_binding_invalid' });
  } finally {
    await bindings.close();
    await db.close();
  }
}, 60_000);

it('projects exact sandbox invoice net, shipping, and tax facts for US tax_exclusive and EU tax_inclusive orders', async () => {
  // 1. US tax_exclusive with $0 shipping (NY subscription) and with $5.00 shipping (NY one-time).
  const usFreeShip = await checkedConfig(baseBrief({
    store: { id: 'us-inv-free', mode: 'test_store' },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    tax: { mode: 'us_exclusive_test_table' },
    offer: { leadingMode: 'one_time' },
    products: [{
      slug: 'cedar-oil', sku: 'CEDAR-OIL', name: 'Cedar Oil', description: 'Cedar oil.',
      details: 'Details.', contents: '100 ml', price: '34.00', subscribable: true, stock: 25, netWeightG: 150,
    }],
    plans: { cadencesDays: [30], defaultCadenceDays: 30, discountPercent: '10' },
    shipping: { flat: '0.00' },
    providers: { payments: 'simulator', email: 'capture', tax: 'local-test-table', shipping: 'manual' },
  }), '0000000000000010');
  const usPaidShip = structuredClone(usFreeShip);
  usPaidShip.offer.shippingMinor = 500;
  usPaidShip.offer.freeShippingFromMinor = 999_999;

  const usDb = await createStoreDatabase(usFreeShip);
  const usFreeBindings = await composeNativeBindings(usDb.runtimeUrl, createOriginPolicy(usFreeShip, 4319), usFreeShip, acceptanceKey);
  const usShipBindings = await composeNativeBindings(usDb.runtimeUrl, createOriginPolicy(usPaidShip, 4319), usPaidShip, acceptanceKey);
  try {
    const nyFree = await buyCart(usFreeBindings, usFreeShip, {
      sku: 'CEDAR-OIL', mode: 'subscription', subdivisionCode: 'NY', city: 'New York', postalCode: '10001',
    });
    const nyShip = await buyCart(usShipBindings, usPaidShip, {
      sku: 'CEDAR-OIL', mode: 'one_time', subdivisionCode: 'NY', city: 'New York', postalCode: '10001',
    });
    let nyCustom: Awaited<ReturnType<typeof buyCart>>;
    let nyCustomFree: Awaited<ReturnType<typeof buyCart>>;
    try {
      // Custom $9.00 quoted shipping rate and $0.00 eligible free-shipping rate with no discount on the $5-flat store.
      customQuoteShipping.resolver = async () => ({
        shippingGrossMinor: 900, hasShipping: true, discounts: [], codeRejections: [], codeRejectionDetails: [],
      });
      nyCustom = await buyCart(usShipBindings, usPaidShip, {
        sku: 'CEDAR-OIL', mode: 'one_time', subdivisionCode: 'NY', city: 'New York', postalCode: '10001',
      });
      expect(nyCustom.quote).toMatchObject({
        subtotalMinor: 3400, discountMinor: 0, shippingMinor: 900, taxMinor: 382, totalMinor: 4682,
      });

      customQuoteShipping.resolver = async () => ({
        shippingGrossMinor: 0, hasShipping: true, discounts: [], codeRejections: [], codeRejectionDetails: [],
      });
      nyCustomFree = await buyCart(usShipBindings, usPaidShip, {
        sku: 'CEDAR-OIL', mode: 'one_time', subdivisionCode: 'NY', city: 'New York', postalCode: '10001',
      });
      expect(nyCustomFree.quote).toMatchObject({
        subtotalMinor: 3400, discountMinor: 0, shippingMinor: 0, taxMinor: 302, totalMinor: 3702,
      });

      // Changing the custom shipping rate mid-checkout refuses a stale quote.
      customQuoteShipping.resolver = async () => ({
        shippingGrossMinor: 900, hasShipping: true, discounts: [], codeRejections: [], codeRejectionDetails: [],
      });
      const staleInput = {
        locale: usPaidShip.market.locales[0] ?? 'en',
        email: `${randomUUID()}@example.test`,
        configuration: usPaidShip.id,
        country: 'US',
        subdivisionCode: 'NY',
        termsAccepted: true,
        termsRevision: usPaidShip.legal.revision,
        firstName: 'Example',
        lastName: 'Buyer',
        phone: '555010100',
        line1: '100 Market Street',
        city: 'New York',
        postalCode: '10001',
        acquisitionCapability: 'subscription-acquisition.v1',
        cart: {
          schemaVersion: 1,
          configuration: usPaidShip.id,
          mode: 'one_time' as const,
          cadenceDays: null,
          lines: [{ sku: 'CEDAR-OIL', quantity: 1 }],
        },
      };
      const quotedBeforeChange = await dispatchAction(usShipBindings, 'offer.validate', staleInput, anonContext(usPaidShip));
      expect(quotedBeforeChange).toMatchObject({ ok: true, value: { shippingMinor: 900, totalMinor: 4682 } });
      customQuoteShipping.resolver = async () => ({
        shippingGrossMinor: 1200, hasShipping: true, discounts: [], codeRejections: [], codeRejectionDetails: [],
      });
      const staleCheckout = await dispatchAction(usShipBindings, 'checkout.create', {
        ...staleInput,
        expectedTotal: (quotedBeforeChange as { value: { expectedTotal: unknown } }).value.expectedTotal,
      }, anonContext(usPaidShip));
      expect(staleCheckout).toMatchObject({ ok: false, code: 'starter_quote_price_changed' });
    } finally {
      customQuoteShipping.resolver = null;
    }
    const buyerPrincipal = randomUUID();
    const freeClient = (await usDb.owner.query<{ client_id: string }>('SELECT client_id FROM public.commerce_orders WHERE id = $1::uuid', [nyFree.orderRef])).rows[0]!.client_id;
    await usDb.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [buyerPrincipal, nyFree.email]);
    await usDb.owner.query('UPDATE public.clients SET principal_id = $1 WHERE id = $2', [buyerPrincipal, freeClient]);

    expect(await runSandboxInvoices(usDb.runtimeUrl, usFreeShip)).toMatchObject({ failures: 0, updated: 4, ok: true });

    const readFacts = async (pool: Pool, orderId: string) => (await pool.query<{
      total_amount_minor: number; tax_minor: number;
      facts: {
        totalNetMinor: number; totalTaxMinor: number; totalGrossMinor: number; chargedTotalGrossMinor: number;
        lines: Array<{ positionKind: string | null; totalNetMinor: number; totalTaxMinor: number; totalGrossMinor: number }>;
      };
    }>(
      `SELECT o.total_amount_minor::int, o.tax_minor::int, f.facts
       FROM public.commerce_orders o
       JOIN public.invoicing_duties d ON d.order_id = o.id AND d.parent_duty_id IS NULL
       JOIN public.invoicing_fact_revisions f ON f.duty_id = d.id
       WHERE o.id = $1::uuid`, [orderId],
    )).rows[0]!;

    // NY $0 shipping: 3060c net + 272c tax = 3332c total, NO fabricated delivery line.
    const freeRow = await readFacts(usDb.owner, nyFree.orderRef);
    expect(freeRow.tax_minor).toBe(272);
    expect(freeRow.facts).toMatchObject({
      totalNetMinor: 3060, totalTaxMinor: 272, totalGrossMinor: 3332, chargedTotalGrossMinor: 3332,
    });
    expect(freeRow.facts.lines.filter(line => line.positionKind === 'delivery')).toEqual([]);
    expect(freeRow.facts.lines).toHaveLength(1);

    // NY $5.00 shipping: 3400c item net + 500c shipping net = 3900c net + tax_minor, exact 1 delivery line with net=500.
    const shipRow = await readFacts(usDb.owner, nyShip.orderRef);
    expect(shipRow.tax_minor).toBeGreaterThan(0);
    expect(shipRow.facts).toMatchObject({
      totalNetMinor: 3900,
      totalTaxMinor: shipRow.tax_minor,
      totalGrossMinor: shipRow.total_amount_minor,
      chargedTotalGrossMinor: shipRow.total_amount_minor,
    });
    const deliveryLines = shipRow.facts.lines.filter(line => line.positionKind === 'delivery');
    expect(deliveryLines).toHaveLength(1);
    expect(deliveryLines[0]!.totalNetMinor).toBe(500);

    // Custom $9.00 shipping flows end-to-end: stored order, shipping_charge adjustment, settled simulator charge, and issued invoice.
    const customRow = await readFacts(usDb.owner, nyCustom.orderRef);
    expect(customRow.total_amount_minor).toBe(4682);
    expect(customRow.tax_minor).toBe(382);
    expect((await usDb.owner.query<{ amount_minor: number }>(
      "SELECT amount_minor::int FROM public.commerce_order_adjustments WHERE order_id = $1::uuid AND kind = 'shipping_charge'",
      [nyCustom.orderRef],
    )).rows).toEqual([{ amount_minor: 900 }]);
    expect((await usDb.owner.query<{ status: string; amount_minor: number; currency_code: string }>(
      'SELECT status, amount_minor::int, currency_code FROM public.commerce_settlement_intents WHERE order_id = $1::uuid',
      [nyCustom.orderRef],
    )).rows).toEqual([{ status: 'settled', amount_minor: 4682, currency_code: 'USD' }]);
    expect(customRow.facts).toMatchObject({
      totalNetMinor: 4300, totalTaxMinor: 382, totalGrossMinor: 4682, chargedTotalGrossMinor: 4682,
    });
    const customDelivery = customRow.facts.lines.filter(line => line.positionKind === 'delivery');
    expect(customDelivery).toHaveLength(1);
    expect(customDelivery[0]).toMatchObject({ totalNetMinor: 900, totalTaxMinor: 80, totalGrossMinor: 980 });

    // Custom $0.00 eligible free shipping flows end-to-end with no shipping_charge adjustment or fabricated delivery invoice line.
    const customFreeRow = await readFacts(usDb.owner, nyCustomFree.orderRef);
    expect(customFreeRow.total_amount_minor).toBe(3702);
    expect(customFreeRow.tax_minor).toBe(302);
    expect((await usDb.owner.query<{ amount_minor: number }>(
      "SELECT amount_minor::int FROM public.commerce_order_adjustments WHERE order_id = $1::uuid AND kind = 'shipping_charge'",
      [nyCustomFree.orderRef],
    )).rows).toEqual([]);
    expect((await usDb.owner.query<{ status: string; amount_minor: number; currency_code: string }>(
      'SELECT status, amount_minor::int, currency_code FROM public.commerce_settlement_intents WHERE order_id = $1::uuid',
      [nyCustomFree.orderRef],
    )).rows).toEqual([{ status: 'settled', amount_minor: 3702, currency_code: 'USD' }]);
    expect(customFreeRow.facts).toMatchObject({
      totalNetMinor: 3400, totalTaxMinor: 302, totalGrossMinor: 3702, chargedTotalGrossMinor: 3702,
    });
    expect(customFreeRow.facts.lines.filter(line => line.positionKind === 'delivery')).toEqual([]);
    expect(customFreeRow.facts.lines).toHaveLength(1);

    // Account invoice PDF download works on the issued tax_exclusive order.
    const usCustomerCtx = () => ({
      config: usFreeShip, commandKey: randomUUID(),
      actor: { customerRef: freeClient, principalRef: buyerPrincipal, operatorRef: null },
    }) as never;
    const usHist = await dispatchAction(usFreeBindings, 'account.invoice', { orderRef: nyFree.orderRef }, usCustomerCtx());
    expect(usHist).toMatchObject({ ok: true, value: { documents: [expect.objectContaining({ status: 'issued' })] } });
    const usDocRef = (usHist as { value: { documents: Array<{ documentRef: string }> } }).value.documents[0]!.documentRef;
    const usPdf = await dispatchAction(usFreeBindings, 'account.invoice', { orderRef: nyFree.orderRef, documentRef: usDocRef }, usCustomerCtx());
    expect(usPdf).toMatchObject({ ok: true, value: { contentType: 'application/pdf' } });
    expect(Buffer.from((usPdf as { value: { base64: string } }).value.base64, 'base64').subarray(0, 8).toString('utf8')).toBe('%PDF-1.4');

    // 2. EU tax_inclusive with 23% VAT and non-zero shipping.
    const euConfig = structuredClone(selectConfiguration());
    euConfig.id = 'eu-inv-inclusive';
    euConfig.mode = 'test_store';
    euConfig.soleStore = '0000000000000011';
    euConfig.features.acquisition = false;
    euConfig.features.research = false;
    euConfig.quote.acquisition.enabled = false;
    euConfig.purchase.taxBasis = 'tax_inclusive';
    euConfig.purchase.tax.vatRateBps = 2300;
    euConfig.offer.shippingMinor = 1000;
    euConfig.offer.freeShippingFromMinor = 999_999;
    const euDb = await createStoreDatabase(euConfig);
    try {
      const euBindings = await composeNativeBindings(euDb.runtimeUrl, createOriginPolicy(euConfig, 4319), euConfig, acceptanceKey);
      try {
        const euOrder = await buyCart(euBindings, euConfig, { sku: euConfig.offer.products[0]!.sku, mode: 'one_time' });
        const euClient = (await euDb.owner.query<{ client_id: string }>('SELECT client_id FROM public.commerce_orders WHERE id = $1::uuid', [euOrder.orderRef])).rows[0]!.client_id;
        const euPrincipal = randomUUID();
        await euDb.owner.query('INSERT INTO public.platform_human_principals(principal_id, email) VALUES ($1, $2)', [euPrincipal, euOrder.email]);
        await euDb.owner.query('UPDATE public.clients SET principal_id = $1 WHERE id = $2', [euPrincipal, euClient]);

        expect(await runSandboxInvoices(euDb.runtimeUrl, euConfig)).toMatchObject({ failures: 0, updated: 1, ok: true });
        const euRow = await readFacts(euDb.owner, euOrder.orderRef);
        expect(euRow.facts.totalTaxMinor).toBeGreaterThan(0);
        expect(euRow.facts.totalNetMinor + euRow.facts.totalTaxMinor).toBe(euRow.total_amount_minor);
        expect(euRow.facts.totalGrossMinor).toBe(euRow.total_amount_minor);
        const euDelivery = euRow.facts.lines.filter(line => line.positionKind === 'delivery');
        expect(euDelivery).toHaveLength(1);
        expect(euDelivery[0]!.totalGrossMinor).toBe(1000);

        const euCustomerCtx = () => ({
          config: euConfig, commandKey: randomUUID(),
          actor: { customerRef: euClient, principalRef: euPrincipal, operatorRef: null },
        }) as never;
        const euHist = await dispatchAction(euBindings, 'account.invoice', { orderRef: euOrder.orderRef }, euCustomerCtx());
        expect(euHist).toMatchObject({ ok: true, value: { documents: [expect.objectContaining({ status: 'issued' })] } });
        const euDocRef = (euHist as { value: { documents: Array<{ documentRef: string }> } }).value.documents[0]!.documentRef;
        const euPdf = await dispatchAction(euBindings, 'account.invoice', { orderRef: euOrder.orderRef, documentRef: euDocRef }, euCustomerCtx());
        expect(euPdf).toMatchObject({ ok: true, value: { contentType: 'application/pdf' } });
        expect(Buffer.from((euPdf as { value: { base64: string } }).value.base64, 'base64').subarray(0, 8).toString('utf8')).toBe('%PDF-1.4');
      } finally {
        await euBindings.close();
      }
    } finally {
      await euDb.close();
    }
  } finally {
    await usShipBindings.close();
    await usFreeBindings.close();
    await usDb.close();
  }
}, 90_000);
});
