import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { isOfferQuoteView } from '../client/live-quote.ts';
import { createPaidMailHost } from '../host/paid-mail.ts';
import type { CaptureValue, PrivateCapture } from '../host/private-capture.ts';
import { createNativeQuoteService, projectQuote } from '../host/quote-composition.ts';
import type { SqlExecutor } from '@openlup/core/readiness';
import {
  buildUsTaxMarketPack,
  createDeterministicUsTaxClient,
  createUsTaxLifecycleBridge,
  ensureGuestQuoteOwner,
  executeUsExclusiveQuote,
  namesTaxAddress,
  exclusiveOfferDigest,
  normalizeUsSubdivision,
  projectCommerceQuoteV2ToV0,
  readTaxPostingSnapshot,
  usesExplicitLocalTestTaxTable,
  validateSubdivisionCode,
} from '../host/us-exclusive-tax.ts';
import { configurations } from '../owned/store.config.ts';
import { resolveProp65Warning, type StoreConfig } from '../shared/config.ts';
import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import { COMMERCE_ORDER_PAID_EMAIL_EVENT_TYPE } from '@openlup/platform/commerce';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { composeCommerceQuoteMoneyV2, planCommerceQuoteMoneyV2, type CommerceQuoteV2 } from '@openlup/platform/pricing';
import { makeTaxQuoteRequest, verifyTaxQuoteResult } from '@openlup/platform/tax';

function makeUsConfig(): StoreConfig {
  const base = structuredClone(Object.values(configurations)[0]!);
  return {
    ...base,
    id: `${base.id}-us`,
    market: { ...base.market, country: 'US', currency: 'USD', timezone: 'America/New_York' },
    offer: {
      ...base.offer,
      products: base.offer.products.map((product, index) => ({
        ...product,
        unitPrice: { amountMinor: product.unitPrice.amountMinor, currency: 'USD' },
        ...(index === 0
          ? { prop65Warning: 'WARNING: This product can expose you to chemicals known to the State of California to cause cancer. For more information go to www.P65Warnings.ca.gov.' }
          : {}),
      })),
    },
    purchase: {
      ...base.purchase,
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'US destination sales tax' },
      taxBasis: 'tax_exclusive',
      taxExclusive: {
        installationRef: `starter-demo:${base.id}-us`,
        accountRef: 'acct_test_us_demo',
        mode: 'test',
        channelKey: 'sandbox',
        providerKey: 'sandbox',
        paymentAccountRef: 'acct_test_us_demo',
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

test('validateSubdivisionCode requires valid codes for US and permits omission for non-US', () => {
  assert.deepEqual(validateSubdivisionCode('US', 'ny'), { ok: true, value: 'NY' });
  assert.deepEqual(validateSubdivisionCode('US', 'US-CA'), { ok: true, value: 'US-CA' });
  assert.deepEqual(validateSubdivisionCode('US', ''), { ok: false });
  assert.deepEqual(validateSubdivisionCode('US', undefined), { ok: false });
  assert.deepEqual(validateSubdivisionCode('US', 'INVALID STATE!'), { ok: false });
  assert.deepEqual(validateSubdivisionCode('ZZ', undefined), { ok: true });
  assert.deepEqual(validateSubdivisionCode('ZZ', ''), { ok: true });
  assert.deepEqual(normalizeUsSubdivision('ny'), { state: 'NY', jurisdiction: 'US-NY' });
  assert.deepEqual(normalizeUsSubdivision('US-CA'), { state: 'CA', jurisdiction: 'US-CA' });
});

test('buildUsTaxMarketPack registers NY and CA sales tax without CO/MN retail delivery fees', () => {
  const config = makeUsConfig();
  const pack = buildUsTaxMarketPack(config);
  assert.equal(pack.market, 'US');
  assert.equal(pack.currency, 'USD');
  assert.deepEqual(pack.fees, []);
  assert.deepEqual(pack.jurisdictions.map(row => row.jurisdiction), ['US-NY', 'US-CA']);
  assert.deepEqual(pack.registrations.map(row => row.state), ['NY', 'CA']);
  assert.equal(pack.subdivisions.US.NY, 'NY');
  assert.equal(pack.subdivisions.US.CA, 'CA');
});

test('deterministic US tax client calculates distinct NY and CA exclusive sales tax amounts', async () => {
  const client = createDeterministicUsTaxClient({ accountRef: 'acct_test_us_demo', mode: 'test' });
  const baseParams = {
    currency: 'usd',
    tax_date: Math.floor(Date.parse('2026-12-01T12:00:00.000Z') / 1000),
    ship_from_details: { address: { line1: '100 Warehouse Way', city: 'Albany', state: 'NY', postal_code: '12207', country: 'US' } },
    line_items: [{
      reference: 'ol-m-1',
      amount: 3900,
      quantity: 1,
      tax_code: 'txcd_99999999',
      tax_behavior: 'exclusive' as const,
      metadata: { input_digest: 'a'.repeat(64), sequence: '0' },
    }],
  };
  const ny = await client.calculations.create({
    ...baseParams,
    customer_details: { address: { line1: '1 Broadway', city: 'New York', state: 'NY', postal_code: '10004', country: 'US' }, address_source: 'shipping' },
  });
  const ca = await client.calculations.create({
    ...baseParams,
    customer_details: { address: { line1: '1 Market St', city: 'San Francisco', state: 'CA', postal_code: '94105', country: 'US' }, address_source: 'shipping' },
  });
  assert.equal(ny.tax_amount_exclusive, 346);
  assert.equal(ny.amount_total, 4246);
  assert.equal(ca.tax_amount_exclusive, 283);
  assert.equal(ca.amount_total, 4183);
  const regs = await client.registrations.list();
  assert.equal(regs.data.length, 2);
});

test('projectCommerceQuoteV2ToV0 preserves exclusive taxTotal and taxCalculationId and passes isOfferQuoteView', async () => {
  const config = makeUsConfig();
  const firstProduct = config.offer.products[0]!;
  const calcId = randomUUID();
  const digest = 'a'.repeat(64);
  const v2 = {
    contractVersion: 'commerce.v1',
    schemaVersion: 2,
    quoteId: randomUUID(),
    status: 'final',
    currency: 'USD',
    amountBasis: 'exclusive',
    payableMinor: 4183,
    netTotal: 3900,
    taxTotal: 283,
    lines: [{
      lineKey: 'line-1',
      sourceOrdinal: 1,
      taxClassKey: 'goods',
      sku: firstProduct.sku,
      mode: 'one_time',
      quantity: 1,
      preDiscountMinor: 3900,
      netMinor: 3900,
      taxMinor: 283,
      lineTotalMinor: 4183,
    }],
    deliveryBuckets: [{
      bucketKey: 'shipping-1',
      taxClassKey: 'shipping',
      kind: 'shipping',
      parts: [{
        preDiscountMinor: 0,
        effectiveMinor: 0,
        discountAllocations: [],
        taxPositions: [],
        netMinor: 0,
        taxMinor: 0,
        lineTotalMinor: 0,
      }],
    }],
    taxEvidence: {
      kind: 'tax_calculation',
      calculationId: calcId,
      taxDate: '2020-06-15T12:00:00.000Z',
      expiresAt: '2026-12-01T12:20:00.000Z',
      evidenceDigest: digest,
    },
    quoteDigest: digest,
    moneyDigest: digest,
    destination: { snapshotRef: randomUUID(), destinationDigest: digest, policyRevision: 'us-policy-v1' },
  } as unknown as CommerceQuoteV2;

  const posting = {
    scope: { adapter: 'local', adapterVersion: '1', accountRef: 'store', mode: 'test' },
    calculationRef: 'calculation-1',
    evidenceDigest: 'b'.repeat(64),
    taxDate: v2.taxEvidence.taxDate,
    calculatedAt: v2.taxEvidence.taxDate,
    expiresAt: v2.taxEvidence.expiresAt,
    reportable: true,
    providerLines: [{ lineKey: 'line-1', providerLineRef: 'provider-1' }],
  };
  const taxPostingSnapshot = await readTaxPostingSnapshot({
    async query(_sql: string, values: string[]) {
      assert.deepEqual(values, [calcId, digest]);
      return { rows: [{ posting }] };
    },
  } as never, v2);
  assert.equal(taxPostingSnapshot?.evidenceDigest, posting.evidenceDigest);
  assert.deepEqual(taxPostingSnapshot?.lines, [{
    lineKey: 'line-1', originalPositionRef: 'provider-1', taxClass: 'goods', netMinor: 3900, taxMinor: 283,
  }]);
  assert.deepEqual(taxPostingSnapshot?.shipping, {
    originalPositionRef: 'shipping:calculation-1', taxClass: 'shipping', netMinor: 0, taxMinor: 0,
  });
  assert.equal(await readTaxPostingSnapshot({
    async query() { return { rows: [{ posting: null }] }; },
  } as never, v2), undefined);
  assert.ok(taxPostingSnapshot);
  const projected = projectCommerceQuoteV2ToV0({
    taxPostingSnapshot,
    v2,
    config,
    products: config.offer.products,
    mode: 'one_time',
    cadenceDays: null,
    starterRequest: digest,
    country: 'US',
    subdivisionCode: 'CA',
  });
  assert.deepEqual(projected.quote.context.taxPostingSnapshot, taxPostingSnapshot);
  assert.equal(projected.quote.taxIncluded, false);
  assert.equal(projected.quote.taxTotal.amountMinor, 283);
  assert.equal(projected.quote.totalGross.amountMinor, 4183);
  assert.equal(projected.quote.context.taxCalculationId, calcId);
  assert.equal(isOfferQuoteView({
    lines: [{ sku: firstProduct.sku, quantity: 1, baseUnitMinor: 3900, unitMinor: 3900, lineMinor: 3900 }],
    subtotalMinor: 3900,
    discountMinor: 0,
    modeDiscountMinor: 0,
    shippingMinor: 0,
    taxMinor: 283,
    taxIncluded: false,
    totalMinor: 4183,
    currency: 'USD',
    mode: 'one_time',
    cadenceDays: null,
  }), true);
});

test('resolveProp65Warning and paid-mail host render sales tax and Prop 65 notice', async () => {
  const config = makeUsConfig();
  const locale = config.market.defaultLocale;
  const firstProduct = config.offer.products[0]!;
  assert.match(resolveProp65Warning(firstProduct, locale) ?? '', /P65Warnings\.ca\.gov/);
  assert.equal(resolveProp65Warning({ attributes: { prop65Warning: 'Custom Prop 65 notice' } }, locale), 'Custom Prop 65 notice');
  assert.equal(resolveProp65Warning({ attributes: {} }, locale), null);

  const orderUuid = randomUUID();
  const clientId = randomUUID();
  const captured = new Map<string, CaptureValue>();
  const capture: PrivateCapture = {
    async read(key) { return captured.get(key) ?? null; },
    async writeOnce(key, value) { if (!captured.has(key)) captured.set(key, value); },
  };
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<{ rows: Row[] }> {
      if (sql.includes('SELECT c.email,c.first_name,c.country')) {
        return { rows: [{ email: 'buyer@example.test', first_name: 'Buyer', country: 'US' }] as unknown as Row[] };
      }
      if (sql.includes('COALESCE(o.tax_minor,0)')) {
        return {
          rows: [{
            contact_id: orderUuid, erased: false,
            email: 'buyer@example.test',
            currency_code: 'USD',
            country: 'US',
            total_amount_minor: 4183,
            tax_minor: 283,
            metadata: {
              orderDraftSnapshot: {
                taxIncluded: false,
                lines: [{ sku: firstProduct.sku, title: firstProduct.slug }],
                totals: { taxTotal: { amountMinor: 283, currency: 'USD' } },
              },
            },
          }] as unknown as Row[],
        };
      }
      if (sql.includes('FROM public.commerce_order_items')) {
        return {
          rows: [{
            quantity: 1,
            line_ordinal: 1,
            source_line_ordinal: 1,
            line_amount_minor: 3900,
            catalog_line_amount_minor: 3900,
            promotion_discount_allocated_minor: 0,
          }] as unknown as Row[],
        };
      }
      if (sql.includes('AS shipping_minor') && sql.includes('o.paid_at IS NOT NULL')) {
        return {
          rows: [{
            client_id: clientId,
            contact_id: orderUuid, erased: false,
            currency_code: 'USD',
            shipping_minor: 0,
            metadata: { orderDraftSnapshot: { lines: [{ sku: firstProduct.sku, title: firstProduct.slug }] } },
          }] as unknown as Row[],
        };
      }
      return { rows: [] };
    },
  };
  const host = createPaidMailHost({ executor, config, capture });
  const handler = host.registry.get(COMMERCE_ORDER_PAID_EMAIL_EVENT_TYPE)!;
  const eventId = randomUUID();
  const now = new Date().toISOString();
  const outcome = await handler.handle({
    id: eventId,
    aggregate_type: 'commerce_order',
    aggregate_id: orderUuid,
    event_type: COMMERCE_ORDER_PAID_EMAIL_EVENT_TYPE,
    idempotency_key: `order_paid_email:${orderUuid}`,
    payload: { orderUuid, orderId: `order_${orderUuid}`, mode: 'one_time' },
    metadata: {},
    status: 'pending',
    attempts: 0,
    error: null,
    available_at: now,
    processed_at: null,
    created_at: now,
  }, new AbortController().signal);
  assert.equal(outcome.kind, 'processed');
  const mail = [...captured.values()][0] as { body: string };
  const expectedTaxLabel = { pl: 'Podatek', en: 'Sales tax' }[locale];
  const expectedAmount = formatCurrencyMinor(283, { currency: 'USD', locale });
  assert.ok(mail.body.includes(`${expectedTaxLabel}: ${expectedAmount}`), `expected tax line in:\n${mail.body}`);
  assert.match(mail.body, /P65Warnings\.ca\.gov/);
});

test('ensureGuestQuoteOwner resolves concurrently inserted guest owner via ON CONFLICT DO NOTHING fallback', async () => {
  const existingId = randomUUID();
  let selectCalls = 0;
  const db = {
    async query(sql: string) {
      if (sql.startsWith('SELECT id, principal_id')) {
        selectCalls += 1;
        return { rows: [] };
      }
      if (sql.includes('ON CONFLICT DO NOTHING')) {
        return { rows: [] };
      }
      if (sql.startsWith('SELECT id FROM public.clients')) {
        selectCalls += 1;
        return { rows: [{ id: existingId }] };
      }
      return { rows: [] };
    },
  };
  const owner = await ensureGuestQuoteOwner(db, 'starter-demo:concurrent');
  assert.equal(owner.clientId, existingId);
  assert.equal(selectCalls, 2);
});

test('executeUsExclusiveQuote rejects non-string subdivisionCode on offer.validate instead of falling back to preview', async () => {
  const config = makeUsConfig();
  const firstProduct = config.offer.products[0]!;
  const noopDb = { async query() { return { rows: [] }; } };
  for (const badSubdivision of [123, { code: 'NY' }, ['CA'], true]) {
    await assert.rejects(
      () => executeUsExclusiveQuote({
        bindings: { pool: noopDb } as never,
        db: noopDb,
        config,
        cart: { schemaVersion: 1, configuration: config.id, lines: [{ sku: firstProduct.sku, quantity: 1 }], mode: 'one_time', cadenceDays: null },
        products: [],
        payload: { subdivisionCode: badSubdivision },
        actor: { customerRef: null },
        requestIdentity: 'a'.repeat(64),
        atTime: '2026-12-01T12:00:00.000Z',
        requireDestination: false,
      }),
      /starter_input_invalid/,
    );
  }
});

test('a US quote asks for tax only with the whole address, and an order refuses a missing part', async () => {
  const config = makeUsConfig();
  const address = { line1: '1 Example Lane', city: 'Example City', subdivisionCode: 'NY', postalCode: '10001' };
  const touched: string[] = [];
  // The estimate reads prices only. Any use of the tax bindings is recorded.
  const bindings = new Proxy({}, { get(_target, name) { touched.push(String(name)); throw new Error('tax_binding_used'); } }) as never;
  const quote = (payload: Record<string, unknown>, requireDestination = false) => executeUsExclusiveQuote({
    bindings, config, payload, requireDestination, products: [], actor: { customerRef: null },
    db: { async query<Row>() {
      return { rows: [{ line_key: 'line-1', price_entry_id: 'price', price_list_id: 'list', unit_price_minor: 1000 }] as unknown as Row[] };
    } },
    cart: { schemaVersion: 1, configuration: config.id, lines: [{ sku: 'ITEM', quantity: 1 }], mode: 'one_time', cadenceDays: null },
    requestIdentity: 'a'.repeat(64), atTime: '2026-12-01T12:00:00.000Z',
  });
  const without = await quote({});
  assert.equal(without.quote.context.taxCalculationId, undefined);
  const incomplete = [{ subdivisionCode: 'NY' }, ...Object.keys(address).flatMap(name =>
    [undefined, null, '', '  '].map(value => ({ ...address, [name]: value })))];
  for (const payload of incomplete) {
    assert.equal(namesTaxAddress(payload), false, 'counts as an estimate: ' + JSON.stringify(payload));
    assert.deepEqual(await quote(payload), without, JSON.stringify(payload));
    await assert.rejects(quote(payload, true), /starter_input_invalid/, JSON.stringify(payload));
  }
  await assert.rejects(quote({ subdivisionCode: 'not a state' }), /starter_input_invalid/);
  assert.deepEqual(touched, []);
  assert.equal(namesTaxAddress(address), true);
  await assert.rejects(quote(address), /tax_binding_used/);
});

test('US estimates rank product discounts with each candidate’s own shipping threshold', async () => {
  const config = makeUsConfig();
  const offer = { ...config.offer, shippingMinor: 500, freeShippingFromMinor: 6000 };
  const price = randomUUID();
  const list = randomUUID();
  const discount = { promotionId: 'five-off', appliesTo: 'order_total' as const, amountOffMinor: 500, reasonCode: 'promotion_v2:fixed_amount' };
  const quote = (unit: number, quantity: number, shippingGrossMinor: number, threshold = 6000, amountOffMinor = 500, definitionDigest = 'b'.repeat(64)) => {
    const sku = threshold === 6000 ? 'ITEM' : 'SECOND';
    return executeUsExclusiveQuote({
      bindings: {} as never,
      db: { async query<Row>() {
        return { rows: [{ line_key: 'line-1', price_entry_id: price, price_list_id: list, unit_price_minor: unit }] as unknown as Row[] };
      } },
      config: { ...config, offer: { ...offer, freeShippingFromMinor: threshold } },
      cart: { schemaVersion: 1, configuration: config.id, lines: [{ sku, quantity }], mode: 'one_time', cadenceDays: null },
      products: [], payload: {}, actor: { customerRef: null },
      requestIdentity: 'a'.repeat(64), atTime: '2026-12-01T12:00:00.000Z',
      resolvePromotions: async subtotal => {
        assert.equal(subtotal, unit * quantity);
        return { definitionDigest, shippingGrossMinor, hasShipping: true, discounts: [{ ...discount, amountOffMinor }],
          codeRejections: [], codeRejectionDetails: [] };
      },
    }).then(result => result.quote);
  };
  for (const [unit, quantity, shipping, threshold] of [
    [6499, 1, 500, 6000], [3250, 2, 0, 6000], [6501, 1, 0, 6000], [7000, 1, 500, 8000],
  ] as const) {
    const estimate = await quote(unit, quantity, shipping, threshold);
    assert.deepEqual(estimate.discounts, [discount]);
    assert.equal(estimate.discountTotalGross.amountMinor, 500);
    assert.equal(estimate.shippingGross?.amountMinor ?? 0, shipping);
    assert.equal(estimate.netTotal.amountMinor, unit * quantity - 500 + shipping);
    assert.equal(estimate.context.taxCalculationId, undefined);
  }
  // With a smaller discount than the reintroduced shipping fee, baseline wins.
  assert.deepEqual((await quote(6000, 1, 500, 6000, 100)).discounts, []);
  await assert.rejects(quote(6499, 1, 500, 6000, 500, ''), /purchase_mode_unavailable/);
  await assert.rejects(quote(6499, 1, 0), /starter_quote_unavailable/);
});

test('discount acceptance survives a fresh provider observation but binds tax rules and coverage', () => {
  const digest = (second: number, sourceRef = 'rate-1', coverageDigest = 'coverage-1', sourceDigest?: string) => {
    const from = new Date(Date.UTC(2026, 11, 1, 12, 0, second));
    const position = {
      positionRef: 'tax-1', providerLineRef: 'provider-' + second, resolutionDigest: 'observation-' + second,
      resolution: { assignmentRef: 'goods', policyRevision: 'v1', sourceRef,
        ...(sourceDigest ? { sourceDigest, effective: { from: '2020-01-01T00:00:00.000Z' } }
          : { effective: { from: from.toISOString(), until: new Date(from.getTime() + 1).toISOString() } }) },
    };
    return exclusiveOfferDigest('request', 'price', {
      coverageDigest, lines: [{ taxPositions: [position] }], deliveryBuckets: [],
    } as unknown as CommerceQuoteV2);
  };
  assert.equal(digest(0), digest(5));
  assert.notEqual(digest(0), digest(5, 'rate-2'));
  assert.notEqual(digest(0), digest(5, 'rate-1', 'coverage-2'));
  assert.notEqual(digest(0, 'local', 'coverage-1', 'table-1'), digest(0, 'local', 'coverage-1', 'table-2'));
});

test('a US order cannot reach the threshold that means delivery is never free', async () => {
  const config = makeUsConfig(), sku = config.offer.products[0]!.sku, never = 2_147_483_647;
  const list = randomUUID(), entry = randomUUID();
  const quoted = async (unitPriceMinor: number, threshold: number, shippingMinor = 500, quantity = 1) => executeUsExclusiveQuote({
    bindings: {} as never,
    db: { async query<Row>() { return { rows: [{ sku, line_key: 'line-1', price_entry_id: entry, price_list_id: list, unit_price_minor: unitPriceMinor }] as unknown as Row[] }; } },
    config: { ...config, offer: { ...config.offer, shippingMinor, freeShippingFromMinor: threshold } },
    cart: { schemaVersion: 1, configuration: config.id, lines: [{ sku, quantity }], mode: 'one_time', cadenceDays: null },
    products: [], payload: {}, actor: { customerRef: null }, requestIdentity: 'a'.repeat(64), atTime: new Date().toISOString(),
  });
  for (const amount of [7500, never - 1]) assert.equal((await quoted(amount, never)).quote.shippingGross?.amountMinor, 500, String(amount));
  await assert.rejects(quoted(never, never), /starter_quote_unavailable/u);
  await assert.rejects(quoted(1_073_741_824, never, 500, 2), /starter_quote_unavailable/u);
  assert.equal((await quoted(never - 1, never - 1)).quote.shippingGross?.amountMinor ?? 0, 0);
  assert.equal((await quoted(never, never - 1)).quote.shippingGross?.amountMinor ?? 0, 0);
  assert.equal((await quoted(never, never, 0)).quote.shippingGross?.amountMinor ?? 0, 0);
});

test('US estimates use one store threshold across SKUs after the order discount, in either cart order', async () => {
  const config = makeUsConfig();
  const list = randomUUID();
  const rows = ['FIRST', 'SECOND'].map((sku, index) => ({
    sku, price_entry_id: randomUUID(), price_list_id: list, unit_price_minor: index ? 3500 : 4000,
  }));
  const items = rows.map(({ sku }) => ({ sku, quantity: 1 }));
  // At 7001 the discount restores paid shipping but still saves the buyer 200.
  for (const [threshold, shippingMinor, shipping] of [
    [6000, 500, 0], [7000, 300, 0], [7001, 300, 300], [8000, 500, 500],
  ] as const) {
    for (const lines of [items, [...items].reverse()]) {
      const { quote } = await executeUsExclusiveQuote({
        bindings: {} as never,
        db: { async query<Row>() {
          return { rows: rows.map(row => ({ ...row, line_key: `line-${lines.findIndex(line => line.sku === row.sku) + 1}` })) as unknown as Row[] };
        } },
        config: { ...config, offer: { ...config.offer, shippingMinor, freeShippingFromMinor: threshold } },
        cart: { schemaVersion: 1, configuration: config.id, lines, mode: 'one_time', cadenceDays: null },
        products: [], payload: {}, actor: { customerRef: null },
        requestIdentity: 'a'.repeat(64), atTime: new Date().toISOString(),
        resolvePromotions: async subtotal => {
          assert.equal(subtotal, 7500);
          return { definitionDigest: 'b'.repeat(64), shippingGrossMinor: shipping, hasShipping: true,
            discounts: [{ promotionId: 'five-off', appliesTo: 'order_total', amountOffMinor: 500, reasonCode: 'promotion_v2:fixed_amount' }],
            codeRejections: [], codeRejectionDetails: [] };
        },
      });
      assert.equal(quote.shippingGross?.amountMinor ?? 0, shipping);
      assert.equal(quote.netTotal.amountMinor, 7000 + shipping);
    }
  }
});

test('local US test tax table computes exact tax for NY/CA and 0 for tax-free OR, and never auto-opts external providers', async () => {
  const config = makeUsConfig();
  config.purchase.taxExclusive = { ...config.purchase.taxExclusive!, registeredSubdivisions: ['NY', 'CA', 'OR'] };
  assert.equal(usesExplicitLocalTestTaxTable(config), false);
  const localConfig: StoreConfig = { ...config, briefProviders: { payments: 'simulator', email: 'capture', tax: 'local-test-table', shipping: 'manual' } };
  assert.equal(usesExplicitLocalTestTaxTable(localConfig), true);
  const externalConfig: StoreConfig = { ...config, briefProviders: { payments: 'simulator', email: 'capture', tax: 'external-tax', shipping: 'manual' } };
  assert.equal(usesExplicitLocalTestTaxTable(externalConfig), false);
  const bridge = createUsTaxLifecycleBridge({ config: localConfig, now: () => new Date('2020-06-15T12:00:00.000Z') });
  const cfg = localConfig.purchase.taxExclusive!;
  const planned = planCommerceQuoteMoneyV2({
    currency: 'USD',
    listBasis: 'exclusive',
    engine: 'promotion-engine.v2',
    price: { priceListRef: 'pl-1', priceEvidenceRef: 'ev-1', priceContextDigest: 'b'.repeat(64), classMapRevision: cfg.classMapRevision },
    lines: [{ lineKey: 'line-1', sourceOrdinal: 1, sku: 'SKU-1', mode: 'one_time', quantity: 1, unitBasisMinor: 2900, amountKind: 'net', taxClassKey: cfg.defaultTaxClassKey, assignmentRef: 'assign:sku:SKU-1' }],
    baseline: {
      amountBasis: 'exclusive',
      deliverySelectionRef: 'starter-delivery:carrier-us:ground',
      feeLines: [],
      delivery: [{ bucketKey: 'shipping-1', kind: 'shipping', taxClassKey: cfg.shippingTaxClassKey, assignmentRef: 'assign:shipping:ground',
        carrierRef: cfg.carrierRef, serviceRef: cfg.serviceRef, cost: { ref: 'cost:ground', currency: 'USD', amountMinor: 500 },
        separatelyStated: true, amountMinor: 500 }],
    },
  });
  assert.equal(planned.kind, 'planned');
  const quoteFor = async (state: 'NY' | 'CA' | 'OR') => bridge.taxAdapter.quote(makeTaxQuoteRequest(`local-table-${state}`, {
    scope: bridge.marketPack.scope,
    market: 'US',
    currency: 'USD',
    purpose: 'final',
    taxDate: '2020-06-15T12:00:00.000Z',
    shipFromRef: cfg.shipFromRef,
    policyRevision: cfg.policyRevision,
    classMapRevision: cfg.classMapRevision,
    money: { ...planned.moneyInput, amountBasis: 'exclusive' },
    destination: {
      snapshotRef: `dst-${state}`,
      digest: 'a'.repeat(64),
      policyRevision: cfg.policyRevision,
      address: { countryCode: 'US', subdivisionCode: state, postalCode: state === 'OR' ? '97201' : state === 'CA' ? '94105' : '10004', city: 'Test', line1: '1 Main St' },
    },
    lines: [{ lineKey: 'line-1', sku: 'SKU-1', mode: 'one_time', taxClass: cfg.defaultTaxClassKey, assignmentRef: 'assign:sku:SKU-1' }],
    delivery: [{
      bucketKey: 'shipping-1', carrierRef: cfg.carrierRef, serviceRef: cfg.serviceRef,
      separatelyStated: true, taxClass: cfg.shippingTaxClassKey, assignmentRef: 'assign:shipping:ground',
      cost: { ref: 'cost:ground', currency: 'USD', amountMinor: 500 },
    }],
    required: [
      { target: { kind: 'line', key: 'line-1' }, jurisdiction: `US-${state}`, taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
      { target: { kind: 'delivery', key: 'shipping-1' }, jurisdiction: `US-${state}`, taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
    ],
    coverage: {
      schemaVersion: 1,
      accountRef: cfg.accountRef,
      revision: 'us-local-v1',
      declarations: ['NY', 'CA', 'OR'].map(code => ({
        jurisdiction: `US-${code}`, taxKind: 'sales_tax', status: 'registered' as const,
        effective: { from: '2020-01-01T00:00:00.000Z' }, actorRef: 'test', recordedAt: '2020-01-01T00:00:00.000Z',
      })),
    },
  }));
  const ny = await quoteFor('NY');
  const ca = await quoteFor('CA');
  const or = await quoteFor('OR');
  assert.equal(ny.kind, 'final');
  assert.equal(ca.kind, 'final');
  assert.equal(or.kind, 'final');
  assert.equal(ny.money.taxTotal, 302);
  assert.equal(ca.money.taxTotal, 246);
  assert.equal(or.money.taxTotal, 0);
});

test('US sale authority requires a bound test profile and rechecks withdrawal and restore holds', async () => {
  const { renewalSalePolicy } = await import('../host/renewal-sale-policy.ts');
  const { mixedPaymentScope, referenceCardProvider } = await import('../host/us-exclusive-tax.ts');
  const config = makeUsConfig();
  const cfg = config.purchase.taxExclusive!;
  cfg.channelKey = cfg.providerKey = referenceCardProvider;
  config.renewal.enabled = true;
  delete config.briefProviders;
  const offline = createUsTaxLifecycleBridge({ config });
  let capable = true;
  const lifecycle = { ...offline, offline: false, reportingInstallationRef: cfg.installationRef, taxAdapter: { ...offline.taxAdapter,
    capabilities: () => ({ ...offline.taxAdapter.capabilities(), reversals: capable ? ['full', 'lines'] as const : ['full'] as const }) } };
  let held = false;
  const db = { query: async () => ({ rows: held ? [{ value_text: 'unreadable' }] : [] }) } as unknown as Parameters<typeof renewalSalePolicy>[0];
  const owner = { paymentScope: mixedPaymentScope(config)!, taxScope: offline.marketPack.scope, revision: 'v1',
    captureMs: 2000, postingMs: 2000, probeLimit: 2, authorized: async () => true, attest: async () => null };
  config.renewal.usSaleRetry = false;
  assert.equal(renewalSalePolicy(db, config, lifecycle, owner), undefined);
  config.renewal.usSaleRetry = true;
  assert.equal(renewalSalePolicy(db, config, offline, owner), undefined);
  assert.equal(renewalSalePolicy(db, config, lifecycle, { ...owner, probeLimit: 4 }), undefined);
  assert.equal(renewalSalePolicy(db, config, lifecycle, { ...owner, taxScope: { ...owner.taxScope, accountRef: 'different' } }), undefined);
  assert.equal(renewalSalePolicy(db, config, { ...lifecycle, reportingInstallationRef: 'other' }, owner), undefined);
  const policy = renewalSalePolicy(db, config, lifecycle, owner)!;
  assert.equal(await policy.authorized(), true);
  held = true;
  assert.equal(await policy.authorized(), false);
  held = false;
  capable = false;
  assert.equal(await policy.authorized(), false);
  capable = true;
  owner.authorized = async () => { owner.revision = 'v2'; return true; };
  assert.equal(await policy.authorized(), false);
});

test('US tax-exclusive quotes honor custom and free shipping rates with and without discounts and invalidate stale quotes', async () => {
  const base = makeUsConfig();
  const config: StoreConfig = {
    ...base,
    offer: { ...base.offer, shippingMinor: 500, freeShippingFromMinor: 6000 },
    briefProviders: { payments: 'simulator', email: 'capture', tax: 'local-test-table', shipping: 'manual' },
  };
  const cfg = config.purchase.taxExclusive!;
  const price = randomUUID();
  const list = randomUUID();
  const sku = config.offer.products[0]!.sku;
  const atTime = '2020-06-15T12:00:00.000Z';
  const defaultTerms = { version: 'shipping-threshold.v1' as const, currency: 'USD', flatMinor: 500, freeThresholdMinor: 6000 };
  const customTerms = { version: 'shipping-threshold.v1' as const, currency: 'USD', flatMinor: 900, freeThresholdMinor: 10_000 };
  const fiveOff = { promotionId: 'five-off', appliesTo: 'order_total' as const, amountOffMinor: 500, reasonCode: 'promotion_v2:fixed_amount' };

  const estimate = (
    unitMinor: number,
    resolvePromotions: NonNullable<Parameters<typeof executeUsExclusiveQuote>[0]['resolvePromotions']>,
  ) => executeUsExclusiveQuote({
    bindings: {} as never,
    db: { async query<Row>() {
      return { rows: [{ line_key: 'line-1', price_entry_id: price, price_list_id: list, unit_price_minor: unitMinor }] as unknown as Row[] };
    } },
    config,
    cart: { schemaVersion: 1, configuration: config.id, lines: [{ sku, quantity: 1 }], mode: 'one_time', cadenceDays: null },
    products: config.offer.products,
    payload: {},
    actor: { customerRef: null },
    requestIdentity: 'a'.repeat(64),
    atTime,
    resolvePromotions,
  }).then(result => result.quote);

  // 1. No-discount $40 goods: $5 default vs $9 custom quoted vs $0 eligible free vs custom threshold terms.
  const noDiscountDefault = await estimate(4000, async () => ({
    shippingGrossMinor: 500, hasShipping: true, shippingTerms: defaultTerms,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.equal(noDiscountDefault.shippingGross?.amountMinor, 500);
  assert.equal(noDiscountDefault.netTotal.amountMinor, 4500);
  assert.deepEqual(noDiscountDefault.context.shippingTerms, defaultTerms);

  const noDiscountCustom = await estimate(4000, async () => ({
    shippingGrossMinor: 900, hasShipping: true, customShipping: true,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.equal(noDiscountCustom.shippingGross?.amountMinor, 900);
  assert.equal(noDiscountCustom.netTotal.amountMinor, 4900);
  assert.equal(noDiscountCustom.context.shippingTerms, undefined);

  const noDiscountFree = await estimate(4000, async () => ({
    shippingGrossMinor: 0, hasShipping: true, customShipping: true,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.equal(noDiscountFree.shippingGross, undefined);
  assert.equal(noDiscountFree.netTotal.amountMinor, 4000);
  assert.equal(noDiscountFree.context.shippingTerms, undefined);

  const noDiscountCustomTerms = await estimate(4000, async () => ({
    shippingGrossMinor: 900, hasShipping: true, customShipping: true, shippingTerms: customTerms,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.equal(noDiscountCustomTerms.shippingGross?.amountMinor, 900);
  assert.equal(noDiscountCustomTerms.netTotal.amountMinor, 4900);
  assert.deepEqual(noDiscountCustomTerms.context.shippingTerms, customTerms);

  // 2. With-discount $40 goods + $5 off: default $5 vs custom $9 vs custom $0 free.
  const withDiscountDefault = await estimate(4000, async () => ({
    definitionDigest: 'b'.repeat(64), shippingGrossMinor: 500, hasShipping: true, shippingTerms: defaultTerms,
    discounts: [fiveOff], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.deepEqual(withDiscountDefault.discounts, [fiveOff]);
  assert.equal(withDiscountDefault.shippingGross?.amountMinor, 500);
  assert.equal(withDiscountDefault.netTotal.amountMinor, 4000);
  assert.deepEqual(withDiscountDefault.context.shippingTerms, defaultTerms);

  const withDiscountCustom = await estimate(4000, async () => ({
    definitionDigest: 'b'.repeat(64), shippingGrossMinor: 900, hasShipping: true, customShipping: true,
    discounts: [fiveOff], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.deepEqual(withDiscountCustom.discounts, [fiveOff]);
  assert.equal(withDiscountCustom.shippingGross?.amountMinor, 900);
  assert.equal(withDiscountCustom.netTotal.amountMinor, 4400);
  assert.equal(withDiscountCustom.context.shippingTerms, undefined);

  const withDiscountFree = await estimate(4000, async () => ({
    definitionDigest: 'b'.repeat(64), shippingGrossMinor: 0, hasShipping: true, customShipping: true,
    discounts: [fiveOff], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.deepEqual(withDiscountFree.discounts, [fiveOff]);
  assert.equal(withDiscountFree.shippingGross, undefined);
  assert.equal(withDiscountFree.netTotal.amountMinor, 3500);
  assert.equal(withDiscountFree.context.shippingTerms, undefined);

  // Custom shippingTerms threshold crossing with discount: $42 goods, $40 free threshold, $9 flat, $5 off -> post-discount $37 < $40 reintroduces $9 ($46 > $42), so baseline wins.
  const crossingTerms = { version: 'shipping-threshold.v1' as const, currency: 'USD', flatMinor: 900, freeThresholdMinor: 4000 };
  const crossing = await estimate(4200, async () => ({
    definitionDigest: 'b'.repeat(64), shippingGrossMinor: 900, hasShipping: true, customShipping: true, shippingTerms: crossingTerms,
    discounts: [fiveOff], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.deepEqual(crossing.discounts, []);
  assert.equal(crossing.shippingGross, undefined);
  assert.equal(crossing.netTotal.amountMinor, 4200);
  assert.deepEqual(crossing.context.shippingTerms, crossingTerms);

  // Fail-closed guards: default shipping mismatch, wrong currency on shippingTerms, and never-free sentinel on custom shippingTerms.
  await assert.rejects(estimate(4000, async () => ({
    shippingGrossMinor: 0, hasShipping: true,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  })), /starter_quote_unavailable/);
  await assert.rejects(estimate(4000, async () => ({
    shippingGrossMinor: 900, hasShipping: true, customShipping: true,
    shippingTerms: { ...customTerms, currency: 'EUR' },
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  })), /starter_quote_unavailable/);
  await assert.rejects(estimate(2_147_483_647, async () => ({
    shippingGrossMinor: 900, hasShipping: true, customShipping: true,
    shippingTerms: { version: 'shipping-threshold.v1', currency: 'USD', flatMinor: 900, freeThresholdMinor: 2_147_483_647 },
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  })), /starter_quote_unavailable/);

  // 3. Full NY tax projection parity across $5 default ($45), $9 custom ($49), and $0 free ($40), plus stale-quote invalidation.
  const bridge = createUsTaxLifecycleBridge({ config, now: () => new Date(atTime) });
  const projectWithTax = async (shippingMinor: number, shippingTerms?: typeof defaultTerms, withDiscount = false) => {
    const threshold = shippingTerms ? { flatMinor: shippingTerms.flatMinor, freeThresholdMinor: shippingTerms.freeThresholdMinor } : undefined;
    const priceContextDigest = createHash('sha256').update(JSON.stringify({ shippingMinor, threshold: threshold ?? null, withDiscount })).digest('hex');
    const deliveryBucket = {
      bucketKey: 'shipping-1', kind: 'shipping' as const, taxClassKey: cfg.shippingTaxClassKey,
      assignmentRef: `assign:shipping:${cfg.serviceRef}`, carrierRef: cfg.carrierRef, serviceRef: cfg.serviceRef,
      cost: { ref: `cost:${cfg.serviceRef}`, currency: 'USD', amountMinor: shippingMinor },
      separatelyStated: true, amountMinor: shippingMinor, ...(threshold ? { threshold } : {}),
    };
    const planInput = {
      currency: 'USD',
      listBasis: 'exclusive' as const,
      engine: 'promotion-engine.v2' as const,
      price: { priceListRef: list, priceEvidenceRef: `price-list:${list}`, priceContextDigest, classMapRevision: cfg.classMapRevision },
      lines: [{ lineKey: 'line-1', sourceOrdinal: 1, sku, mode: 'one_time' as const, quantity: 1, unitBasisMinor: 4000, amountKind: 'net' as const, taxClassKey: cfg.defaultTaxClassKey, assignmentRef: `assign:sku:${sku}` }],
      baseline: {
        amountBasis: 'exclusive' as const,
        deliverySelectionRef: `starter-delivery:${cfg.carrierRef}:${cfg.serviceRef}`,
        feeLines: [],
        delivery: [deliveryBucket],
      },
      ...(withDiscount ? {
        selected: {
          amountBasis: 'exclusive' as const,
          deliverySelectionRef: `starter-delivery:${cfg.carrierRef}:${cfg.serviceRef}`,
          feeLines: [],
          delivery: [deliveryBucket],
          adjustments: [{
            amountOffMinor: fiveOff.amountOffMinor, adjustmentRef: fiveOff.promotionId,
            evidenceRef: createHash('sha256').update(canonicalCatalogDraftJson(fiveOff), 'utf8').digest('hex'),
            appliesTo: fiveOff.appliesTo, target: { lineKeys: ['line-1'] },
          }],
        },
      } : {}),
    };
    const planned = planCommerceQuoteMoneyV2(planInput);
    assert.equal(planned.kind, 'planned');
    const taxRequest = makeTaxQuoteRequest(`parity-${shippingMinor}-${withDiscount ? 'disc' : 'none'}`, {
      scope: bridge.marketPack.scope, market: 'US', currency: 'USD', purpose: 'final', taxDate: atTime,
      shipFromRef: cfg.shipFromRef, policyRevision: cfg.policyRevision, classMapRevision: cfg.classMapRevision,
      money: { ...planned.moneyInput, amountBasis: 'exclusive' },
      destination: {
        snapshotRef: 'dst-ny', digest: 'a'.repeat(64), policyRevision: cfg.policyRevision,
        address: { countryCode: 'US', subdivisionCode: 'NY', postalCode: '10004', city: 'New York', line1: '1 Broadway' },
      },
      lines: [{ lineKey: 'line-1', sku, mode: 'one_time', taxClass: cfg.defaultTaxClassKey, assignmentRef: `assign:sku:${sku}` }],
      delivery: [{
        bucketKey: 'shipping-1', carrierRef: cfg.carrierRef, serviceRef: cfg.serviceRef,
        separatelyStated: true, taxClass: cfg.shippingTaxClassKey, assignmentRef: `assign:shipping:${cfg.serviceRef}`,
        cost: { ref: `cost:${cfg.serviceRef}`, currency: 'USD', amountMinor: shippingMinor },
      }],
      required: [
        { target: { kind: 'line', key: 'line-1' }, jurisdiction: 'US-NY', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
        { target: { kind: 'delivery', key: 'shipping-1' }, jurisdiction: 'US-NY', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
      ],
      coverage: {
        schemaVersion: 1, accountRef: cfg.accountRef, revision: 'us-local-v1',
        declarations: [{ jurisdiction: 'US-NY', taxKind: 'sales_tax', status: 'registered', effective: { from: '2020-01-01T00:00:00.000Z' }, actorRef: 'test', recordedAt: '2020-01-01T00:00:00.000Z' }],
      },
    });
    const taxResult = await bridge.taxAdapter.quote(taxRequest);
    assert.equal(taxResult.kind, 'final');
    assert.equal(verifyTaxQuoteResult(taxRequest, taxResult), undefined);
    const composed = composeCommerceQuoteMoneyV2({
      planInput,
      facts: {
        catalogueEvidenceRef: `starter-catalogue:${config.id}`, mode: 'one_time',
        destination: { snapshotRef: randomUUID(), schemaVersion: 2, destinationDigest: 'a'.repeat(64), policyRevision: cfg.policyRevision },
        paymentLimits: { profileRef: 'sandbox-profile', revision: 'v1', channelKey: cfg.channelKey, currency: 'USD', minMinor: 50, maxMinor: 99_999_999 },
        coverageDigest: taxResult.evidence.coverage.digest,
      },
      allocationIds: withDiscount ? [{ ref: { kind: 'merchandise', lineKey: 'line-1', sourceOrdinal: 1 }, sequence: 1, allocationId: randomUUID() }] : [],
      taxEvidence: { kind: 'tax_calculation', calculationId: randomUUID(), taxDate: atTime, expiresAt: '2020-06-15T12:20:00.000Z', evidenceDigest: 'd'.repeat(64) },
      verifiedMoney: taxResult.money,
      positions: taxResult.evidence.positions.tax.map(({ cell, ratePercent: _rate, ...meta }) => ({
        ...meta, jurisdictionRef: cell.jurisdiction, level: cell.level, taxKind: cell.taxKind,
      })),
      feeLines: [],
    });
    assert.equal(composed.kind, 'composed');
    return projectCommerceQuoteV2ToV0({
      v2: {
        contractVersion: 'commerce.v1', schemaVersion: 2, quoteId: randomUUID(), status: 'final',
        ...composed.money, moneyDigest: composed.moneyDigest, quoteDigest: composed.moneyDigest,
      } as unknown as CommerceQuoteV2,
      config, products: config.offer.products, mode: 'one_time', cadenceDays: null,
      starterRequest: 'a'.repeat(64), country: 'US', subdivisionCode: 'NY',
      discounts: withDiscount ? [fiveOff] : [],
      shippingTerms,
    }).quote;
  };
  const taxDefault = await projectWithTax(500, defaultTerms);
  const taxCustom = await projectWithTax(900, undefined);
  const taxFree = await projectWithTax(0, undefined);

  assert.equal(taxDefault.shippingGross?.amountMinor, 500);
  assert.equal(taxDefault.netTotal.amountMinor, 4500);
  assert.equal(taxDefault.taxTotal.amountMinor, 399);
  assert.equal(taxDefault.totalGross.amountMinor, 4899);
  assert.deepEqual(taxDefault.context.shippingTerms, defaultTerms);

  assert.equal(taxCustom.shippingGross?.amountMinor, 900);
  assert.equal(taxCustom.netTotal.amountMinor, 4900);
  assert.equal(taxCustom.taxTotal.amountMinor, 435);
  assert.equal(taxCustom.totalGross.amountMinor, 5335);
  assert.equal(taxCustom.context.shippingTerms, undefined);

  assert.equal(taxFree.shippingGross, undefined);
  assert.equal(taxFree.netTotal.amountMinor, 4000);
  assert.equal(taxFree.taxTotal.amountMinor, 355);
  assert.equal(taxFree.totalGross.amountMinor, 4355);
  assert.equal(taxFree.context.shippingTerms, undefined);

  // Discounted NY tax parity across $5 default ($40), $9 custom ($44), and $0 free ($35).
  const discDefault = await projectWithTax(500, defaultTerms, true);
  const discCustom = await projectWithTax(900, undefined, true);
  const discFree = await projectWithTax(0, undefined, true);
  assert.equal(discDefault.netTotal.amountMinor, 4000);
  assert.equal(discDefault.taxTotal.amountMinor, 355);
  assert.equal(discDefault.totalGross.amountMinor, 4355);
  assert.deepEqual(discDefault.context.shippingTerms, defaultTerms);
  assert.equal(discCustom.netTotal.amountMinor, 4400);
  assert.equal(discCustom.taxTotal.amountMinor, 391);
  assert.equal(discCustom.totalGross.amountMinor, 4791);
  assert.equal(discCustom.context.shippingTerms, undefined);
  assert.equal(discFree.netTotal.amountMinor, 3500);
  assert.equal(discFree.taxTotal.amountMinor, 311);
  assert.equal(discFree.totalGross.amountMinor, 3811);
  assert.equal(discFree.context.shippingTerms, undefined);

  // Changing the shipping rate changes quoteDigest and totalGross (stale expectedTotal triggers starter_quote_price_changed).
  assert.notEqual(taxCustom.context.quoteDigest, taxDefault.context.quoteDigest);
  assert.notEqual(taxCustom.context.quoteDigest, taxFree.context.quoteDigest);
  assert.notEqual(taxCustom.totalGross.amountMinor, taxDefault.totalGross.amountMinor);
  assert.notEqual(taxCustom.totalGross.amountMinor, taxFree.totalGross.amountMinor);

  // 4. hasShipping: false rejects non-zero amounts or shippingTerms, and omits shipping when zero.
  await assert.rejects(estimate(4000, async () => ({
    shippingGrossMinor: 900, hasShipping: false, customShipping: true,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  })), /starter_quote_unavailable/);
  await assert.rejects(estimate(4000, async () => ({
    shippingGrossMinor: 0, hasShipping: false, customShipping: true, shippingTerms: customTerms,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  })), /starter_quote_unavailable/);
  const noShipping = await estimate(4000, async () => ({
    shippingGrossMinor: 0, hasShipping: false, customShipping: true,
    discounts: [], codeRejections: [], codeRejectionDetails: [],
  }));
  assert.equal(noShipping.shippingGross, undefined);
  assert.equal(noShipping.netTotal.amountMinor, 4000);
  assert.equal(noShipping.context.shippingTerms, undefined);

  // 5. Out-of-bounds shippingGrossMinor (negative, NaN, float, > MAX_INT32, MAX_SAFE_INTEGER) fails closed.
  for (const invalidShipping of [-1, Number.NaN, 12.5, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(estimate(4000, async () => ({
      shippingGrossMinor: invalidShipping, hasShipping: true, customShipping: true,
      discounts: [], codeRejections: [], codeRejectionDetails: [],
    })), /starter_quote_unavailable/, `shippingGrossMinor=${String(invalidShipping)}`);
  }

  // 6. Pre-effectiveFrom default shipping omits shippingTerms and honors $0 shipping consistently.
  const futurePolicyConfig: StoreConfig = {
    ...config,
    quote: { ...config.quote, policy: { ...config.quote.policy, effectiveFrom: '2026-01-01T00:00:00.000Z' } },
  };
  const preEffective = (await executeUsExclusiveQuote({
    bindings: {} as never,
    db: { async query<Row>() {
      return { rows: [{ line_key: 'line-1', price_entry_id: price, price_list_id: list, unit_price_minor: 4000 }] as unknown as Row[] };
    } },
    config: futurePolicyConfig,
    cart: { schemaVersion: 1, configuration: futurePolicyConfig.id, lines: [{ sku, quantity: 1 }], mode: 'one_time', cadenceDays: null },
    products: futurePolicyConfig.offer.products,
    payload: {},
    actor: { customerRef: null },
    requestIdentity: 'a'.repeat(64),
    atTime,
    resolvePromotions: async () => ({
      shippingGrossMinor: 0, hasShipping: true, discounts: [], codeRejections: [], codeRejectionDetails: [],
    }),
  })).quote;
  assert.equal(preEffective.shippingGross, undefined);
  assert.equal(preEffective.netTotal.amountMinor, 4000);
  assert.equal(preEffective.context.shippingTerms, undefined);

  // 7. Subscription mode with custom $9 and free $0 shipping propagates into renewalSchedule without fabricating terms.
  const subConfig: StoreConfig = {
    ...config,
    quote: { ...config.quote, acquisition: { ...config.quote.acquisition, enabled: false } },
  };
  const subscriptionQuote = (shippingGrossMinor: number) => executeUsExclusiveQuote({
    bindings: {} as never,
    db: { async query<Row>() {
      return { rows: [{
        line_key: 'line-1', sku_id: randomUUID(), document_revision_id: randomUUID(), document_digest: 'e'.repeat(64),
        price_list_id: list, base_price_entry_id: price, base_unit_minor: 4400,
        policy_revision_id: randomUUID(), policy_digest: 'f'.repeat(64), unit_price_minor: 4000,
      }] as unknown as Row[] };
    } },
    config: subConfig,
    cart: { schemaVersion: 1, configuration: subConfig.id, lines: [{ sku, quantity: 1 }], mode: 'subscription', cadenceDays: 28 },
    products: subConfig.offer.products,
    payload: {},
    actor: { customerRef: null },
    requestIdentity: 'a'.repeat(64),
    atTime,
    resolvePromotions: async () => ({
      shippingGrossMinor, hasShipping: true, customShipping: true,
      discounts: [], codeRejections: [], codeRejectionDetails: [],
    }),
  });
  const subCustom = await subscriptionQuote(900);
  assert.equal(subCustom.quote.shippingGross?.amountMinor, 900);
  assert.equal(subCustom.quote.context.shippingTerms, undefined);
  assert.deepEqual(projectQuote(subCustom, 1).renewalSchedule, {
    ...projectQuote(subCustom, 1).renewalSchedule,
    nextShippingMinor: 900, regularShippingMinor: 900, nextTotalMinor: 4900, regularTotalMinor: 4900,
  });
  const subFree = await subscriptionQuote(0);
  assert.equal(subFree.quote.shippingGross, undefined);
  assert.equal(subFree.quote.context.shippingTerms, undefined);
  assert.deepEqual(projectQuote(subFree, 1).renewalSchedule, {
    ...projectQuote(subFree, 1).renewalSchedule,
    nextShippingMinor: 0, regularShippingMinor: 0, nextTotalMinor: 4000, regularTotalMinor: 4000,
  });

  // 8. US tax_exclusive purchaseSelection exclusiveReview signs and verifies cleanly when shippingTerms is omitted.
  const keyring = { current: 'k'.repeat(48) };
  const purchaseSelection = {
    schemaVersion: 2 as const,
    configuration: config.id,
    lines: [{ lineKey: 'line-1', sku, quantity: 1, mode: 'one_time' as const }],
  };
  const reviewExpiresAt = '2020-06-15T12:20:00.000Z';
  const until = String(Date.parse(reviewExpiresAt));
  const exclusiveOffer = 'e'.repeat(64);
  const mixedSnapshot = {
    contractVersion: 'commerce.v1' as const,
    quote: {
      ...taxCustom,
      context: {
        ...taxCustom.context,
        exclusiveOffer,
        purchaseSelection,
        reviewExpiresAt,
      },
    },
  };
  assert.equal('shippingTerms' in mixedSnapshot.quote.context, false);
  const expectedToken = `us-mixed-v1.${until}.` + createHmac('sha256', keyring.current).update(canonicalCatalogDraftJson([
    until, exclusiveOffer, purchaseSelection, null,
    mixedSnapshot.quote.lines, mixedSnapshot.quote.shippingGross ?? null, mixedSnapshot.quote.taxTotal, mixedSnapshot.quote.totalGross,
  ])).digest('hex');
  const quoteService = createNativeQuoteService({} as never, {} as never, keyring);
  const observedMixed = {
    atTime,
    hostTime: Date.parse(atTime),
    request: { purchaseSelection },
    snapshot: mixedSnapshot,
  } as unknown as Parameters<typeof quoteService.verify>[0];
  assert.equal(quoteService.verify(observedMixed, { quoteAcceptance: expectedToken }), true);
  assert.throws(
    () => quoteService.verify(observedMixed, { quoteAcceptance: `us-mixed-v1.${until}.${'0'.repeat(64)}` }),
    /starter_quote_refresh_required/,
  );
});
