import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { isOfferQuoteView } from '../client/live-quote.ts';
import { createPaidMailHost } from '../host/paid-mail.ts';
import type { CaptureValue, PrivateCapture } from '../host/private-capture.ts';
import type { SqlExecutor } from '@openlup/core/readiness';
import {
  buildUsTaxMarketPack,
  createDeterministicUsTaxClient,
  normalizeUsSubdivision,
  projectCommerceQuoteV2ToV0,
  validateSubdivisionCode,
} from '../host/us-exclusive-tax.ts';
import { configurations } from '../owned/store.config.ts';
import { resolveProp65Warning, type StoreConfig } from '../shared/config.ts';
import { COMMERCE_ORDER_PAID_EMAIL_EVENT_TYPE } from '@openlup/platform/commerce';
import type { CommerceQuoteV2 } from '@openlup/platform/pricing';

function makeUsConfig(): StoreConfig {
  const base = structuredClone(configurations.supplements!);
  return {
    ...base,
    id: 'supplements-us',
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
        installationRef: 'starter-demo:supplements-us',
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

test('projectCommerceQuoteV2ToV0 preserves exclusive taxTotal and taxCalculationId and passes isOfferQuoteView', () => {
  const config = makeUsConfig();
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
      sku: 'ASTER-DAWN-60',
      mode: 'one_time',
      quantity: 1,
      preDiscountMinor: 3900,
      netMinor: 3900,
      taxMinor: 283,
      lineTotalMinor: 4183,
    }],
    deliveryBuckets: [{
      bucketKey: 'shipping-1',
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
      taxDate: '2026-12-01T12:00:00.000Z',
      expiresAt: '2026-12-01T12:20:00.000Z',
      evidenceDigest: digest,
    },
    quoteDigest: digest,
    moneyDigest: digest,
    destination: { snapshotRef: randomUUID(), destinationDigest: digest, policyRevision: 'us-policy-v1' },
  } as unknown as CommerceQuoteV2;

  const projected = projectCommerceQuoteV2ToV0({
    v2,
    config,
    products: config.offer.products,
    mode: 'one_time',
    cadenceDays: null,
    starterRequest: digest,
    country: 'US',
    subdivisionCode: 'CA',
  });
  assert.equal(projected.quote.taxIncluded, false);
  assert.equal(projected.quote.taxTotal.amountMinor, 283);
  assert.equal(projected.quote.totalGross.amountMinor, 4183);
  assert.equal(projected.quote.context.taxCalculationId, calcId);
  assert.equal(isOfferQuoteView({
    lines: [{ sku: 'ASTER-DAWN-60', quantity: 1, baseUnitMinor: 3900, unitMinor: 3900, lineMinor: 3900 }],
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
  assert.match(resolveProp65Warning(config.offer.products[0], 'en') ?? '', /P65Warnings\.ca\.gov/);
  assert.equal(resolveProp65Warning({ attributes: { prop65Warning: 'Custom Prop 65 notice' } }, 'en'), 'Custom Prop 65 notice');
  assert.equal(resolveProp65Warning(config.offer.products[1], 'en'), null);

  const orderUuid = randomUUID();
  const clientId = randomUUID();
  const captured = new Map<string, CaptureValue>();
  const capture: PrivateCapture = {
    async read(key) { return captured.get(key) ?? null; },
    async writeOnce(key, value) { if (!captured.has(key)) captured.set(key, value); },
  };
  const executor: SqlExecutor = {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<{ rows: Row[] }> {
      if (sql.includes('JOIN public.clients')) {
        return { rows: [{ email: 'buyer@example.test', first_name: 'Buyer', country: 'US' }] as unknown as Row[] };
      }
      if (sql.includes('COALESCE(tax_minor,0)')) {
        return {
          rows: [{
            currency_code: 'USD',
            total_amount_minor: 4183,
            tax_minor: 283,
            metadata: {
              orderDraftSnapshot: {
                taxIncluded: false,
                lines: [{ sku: 'ASTER-DAWN-60', title: 'Dawn' }],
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
      if (sql.includes('SELECT client_id,metadata FROM public.commerce_orders')) {
        return {
          rows: [{
            client_id: clientId,
            metadata: { orderDraftSnapshot: { lines: [{ sku: 'ASTER-DAWN-60', title: 'Dawn' }] } },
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
    idempotency_key: `paid:${orderUuid}`,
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
  assert.match(mail.body, /Sales tax: \$2\.83/);
  assert.match(mail.body, /P65Warnings\.ca\.gov/);
});
