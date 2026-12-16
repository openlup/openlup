// Local PostgreSQL only. Expectations belong to the store, independent of both quote implementations.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { z } from 'zod';
import pg from 'pg';
import { demonstrationMarker } from '../installation/install.ts';
import { demoIdentifier } from '../owned/demo-seed.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { requireCommerceStep } from './storefront-proof-kit.ts';
import { productPath } from '../shared/routes.ts';
import { actionPath } from '../shared/action-path.ts';

const amount = z.int().nonnegative();
const common = {
  id: z.string().min(1), sku: z.string().min(1), quantity: z.int().positive(),
  baseUnitMinor: amount, unitMinor: amount, shippingMinor: amount, taxMinor: amount, totalMinor: amount, discountMinor: amount,
  destination: z.strictObject({ country: z.string(), subdivisionCode: z.string(), city: z.string(),
    postalCode: z.string(), line1: z.string() }).optional(),
};
const expectations = z.strictObject({
  schemaVersion: z.literal(1),
  profiles: z.record(z.string(), z.strictObject({
    offerRevision: z.int().positive(), asOf: z.iso.datetime(), currency: z.string().length(3),
    cases: z.array(z.discriminatedUnion('mode', [
      z.strictObject({ ...common, mode: z.literal('one_time'), cadenceDays: z.null() }),
      z.strictObject({ ...common, mode: z.literal('subscription'), cadenceDays: z.int().positive(),
        nextTotalMinor: amount, regularTotalMinor: amount }),
    ])).min(1),
  })),
});

// Capture the effective entry independently from the offer revision. A reprice
// can change the entry without any deployment or policy revision.
async function priceEvidence(baseURL: string, configuration: string, sku: string, mode: string, quantity: number, reprice = false) {
  const fixtures: { id: string; baseURL: string; ownerUrl?: string; ownerUrlFile?: string }[] =
    JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const host = fixtures.find(entry => entry.id === configuration && entry.baseURL === baseURL);
  const connectionString = host?.ownerUrlFile ? (await readFile(host.ownerUrlFile, 'utf8')).trim() : host?.ownerUrl;
  if (!connectionString) throw new Error('starter_care_browser_fixture_required');
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    const config = selectConfiguration(configuration);
    if (reprice) {
      // Only mutate the disposable demo inside this connection's uncommitted transaction.
      await db.query('BEGIN');
      const result = await db.query(`UPDATE public.price_entries SET unit_price_minor=unit_price_minor+1
        WHERE id=$1 AND active AND mode='one_time'
        AND shobj_description((SELECT oid FROM pg_database WHERE datname=current_database()),'pg_database')=$2`,
      [demoIdentifier(config, 'price', sku + ':one_time'), demonstrationMarker]);
      if (result.rowCount !== 1) throw new Error('proof_demo_price_required');
    }
    const { rows } = await db.query(
      `SELECT e.id, e.price_list_id, e.unit_price_minor, e.amount_kind, e.min_qty, e.valid_from, e.valid_to,
                p.digest AS policy_digest, p.revision_no
         FROM public.price_entries e
         JOIN public.subscription_price_policy_revisions p ON p.price_list_id=e.price_list_id
         WHERE e.variant_id=$1 AND e.price_list_id=$2 AND e.mode='one_time' AND e.min_qty <= $3 AND e.active
         AND e.valid_from <= statement_timestamp() AND (e.valid_to IS NULL OR e.valid_to > statement_timestamp())
         AND p.region_code=$4 AND p.currency=$5 AND p.channel=$6 AND p.effective_from <= statement_timestamp()
         AND (p.effective_to IS NULL OR p.effective_to > statement_timestamp())
         ORDER BY e.min_qty DESC, e.valid_from DESC, e.id LIMIT 1`,
      [demoIdentifier(config, 'sku', sku), demoIdentifier(config, 'price-list', config.market.currency), quantity,
        config.market.country, config.market.currency, config.quote.policy.channel]);
    if (!rows[0]) throw new Error(`commerce_price_missing: ${configuration} ${sku} ${mode}`);
    return { baseUnitMinor: Number(rows[0].unit_price_minor), revision: Number(rows[0].revision_no),
      digest: createHash('sha256').update(JSON.stringify(rows[0])).digest('hex') };
  } finally {
    try { if (reprice) await db.query('ROLLBACK'); } finally { await db.end(); }
  }
}

function readCases(source: string, configuration: string, mode: 'one_time' | 'subscription') {
  const profile = expectations.parse(JSON.parse(source)).profiles[configuration];
  if (!profile) throw new Error(`commerce_expectations_missing: ${configuration}`);
  const config = selectConfiguration(configuration);
  expect(profile.offerRevision, 'stale_offer_revision').toBe(config.quote.policy.revisionNo);
  expect(Date.parse(profile.asOf), 'stale_offer_clock').toBeGreaterThanOrEqual(Date.parse(config.quote.policy.effectiveFrom));
  const cases = profile.cases.filter(row => row.mode === mode);
  expect(cases.length, `commerce_expectations_missing: ${configuration} ${mode}`).toBeGreaterThan(0);
  expect(new Set(profile.cases.map(row => row.id)).size, 'duplicate_commerce_case').toBe(profile.cases.length);
  expect(profile.cases.some(row => row.mode === 'one_time' && row.quantity === config.offer.minUnits),
    `commerce_minimum_one_time_required: ${configuration} quantity ${config.offer.minUnits}`).toBe(true);
  return { profile, cases, config };
}

function checkBasePrice(row: { id: string; baseUnitMinor: number }, price: { baseUnitMinor: number }) {
  expect(price.baseUnitMinor, row.id + ' stale_effective_price').toBe(row.baseUnitMinor);
}

test('commerce expectations reject profiles with only larger one-time carts', async ({ baseURL }, info) => {  expect(baseURL).toBeDefined();
  const configuration = info.project.name;
  const source = await readFile('owned/commerce-expectations.json', 'utf8');
  const { profile, config } = readCases(source, configuration, 'one_time');
  for (const row of profile.cases) {
    if (row.mode === 'one_time') row.quantity = config.offer.minUnits + 1;
  }
  const larger = JSON.stringify({ schemaVersion: 1, profiles: { [configuration]: profile } });
  expect(() => readCases(larger, configuration, 'one_time')).toThrow('commerce_minimum_one_time_required');
});

test('commerce expectations reject stale dates and a changed price at the same policy revision', async ({ baseURL }, info) => {
  const configuration = info.project.name;
  const source = await readFile('owned/commerce-expectations.json', 'utf8');
  const { config, cases } = readCases(source, configuration, 'one_time');
  const stale = JSON.parse(source);
  stale.profiles[configuration].asOf = new Date(Date.parse(config.quote.policy.effectiveFrom) - 1).toISOString();
  expect(() => readCases(JSON.stringify(stale), configuration, 'one_time')).toThrow('stale_offer_clock');
  const row = cases[0]!;
  const observe = (change: boolean) => priceEvidence(baseURL!, configuration, row.sku, row.mode, row.quantity, change);
  const before = await observe(false);
  checkBasePrice(row, before);
  const updated = await observe(true);
  expect(updated.revision).toBe(before.revision);
  expect(updated.digest).not.toBe(before.digest);
  expect(() => checkBasePrice(row, updated)).toThrow('stale_effective_price');
  expect(await observe(false)).toEqual(before);
});

for (const mode of ['one_time', 'subscription'] as const) {
  test(`commerce expectations ${mode}`, async ({ request, baseURL, page }, info) => {
    const configuration = info.project.name;
    const source = await readFile('owned/commerce-expectations.json', 'utf8');
    const { profile, cases, config } = readCases(source, configuration, mode);
    for (const row of cases) {
      const { id, sku, quantity, cadenceDays } = row;
      if (config.purchase.taxBasis === 'tax_exclusive' && !row.destination) throw new Error(`destination_required: ${id}`);
      const price = await priceEvidence(baseURL!, configuration, sku, mode, quantity);
      checkBasePrice(row, price);
      expect(price.revision, id + ' effective policy').toBe(profile.offerRevision);
      // A fresh product page quotes the minimum quantity before a shopper selects a cart.
      if (mode === 'one_time' && quantity === config.offer.minUnits) {
        const product = config.offer.products.find(item => item.sku === sku);
        if (!product) throw new Error(`${id}: product_screen_missing ${sku}`);
        const locale = config.market.defaultLocale;
        await page.goto(productPath(product.slug, locale));
        const display = new Intl.NumberFormat(locale, { style: 'currency', currency: profile.currency })
          .format(row.unitMinor / 100);
        const priceText = page.locator('.product-detail .price');
        await expect(priceText, id + ' product_screen_price_missing').toBeVisible();
        await expect(priceText, id + ' stale_product_screen_price').toHaveText(display);
      }
      const response = await request.post(actionPath('offer.validate'), {
        headers: { Origin: baseURL!, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
        data: { configuration, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, ...row.destination,
          cart: { schemaVersion: 1, configuration, mode, cadenceDays, lines: [{ sku, quantity }] } },
      });
      const reply = await response.json();
      requireCommerceStep(id, 'offer.validate', reply);
      const { currency, shippingMinor, discountMinor, totalMinor, lines, renewalSchedule, quote } = reply.value;
      const taxMinor = quote?.contractVersion === 'commerce.v1' ? quote.taxTotal : quote?.quote?.taxTotal?.amountMinor;
      expect(lines, id).toMatchObject([{ sku, quantity, baseUnitMinor: row.baseUnitMinor, unitMinor: row.unitMinor }]);
      expect({ currency, shippingMinor, discountMinor, taxMinor, totalMinor }, id).toEqual({
        currency: profile.currency, shippingMinor: row.shippingMinor, discountMinor: row.discountMinor,
        taxMinor: row.taxMinor, totalMinor: row.totalMinor,
      });
      if (row.mode === 'subscription') expect(renewalSchedule, id).toMatchObject({
        nextTotalMinor: row.nextTotalMinor, regularTotalMinor: row.regularTotalMinor,
      });
      expect(await priceEvidence(baseURL!, configuration, sku, mode, quantity), id + ' price changed during proof').toEqual(price);
      const digest = createHash('sha256').update(source).digest('hex');
      info.annotations.push({ type: 'commerce-expectation', description: JSON.stringify({
        configuration, id, mode, sku, quantity, currency, priceDigest: price.digest, unitMinor: lines[0].unitMinor,
        shippingMinor, discountMinor, taxMinor, totalMinor, offerRevision: profile.offerRevision, digest,
      }) });
    }
  });
}
