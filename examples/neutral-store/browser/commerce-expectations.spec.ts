// Local PostgreSQL only. Expectations belong to the store, independent of both quote implementations.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import pg from 'pg';
import { storeMarker } from '../host/demonstration-marker.ts';
import { demoIdentifier } from '../owned/demo-seed.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { requireCommerceStep } from './storefront-proof-kit.ts';
import { productPath } from '../shared/routes.ts';
import { actionPath } from '../shared/action-path.ts';
import { checksProductScreenPrice, commerceExpectationsPath, observeBasePriceEvidence, readCommerceExpectations } from '../shared/commerce-expectations.ts';
import { sellsMode } from '../shared/subscription-offer.ts';

const expectationsSource = () => readFile(commerceExpectationsPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
});

// Capture the effective entry independently from the offer revision. A reprice
// can change the entry without any deployment or policy revision.
async function priceEvidence(baseURL: string, configuration: string, sku: string, mode: 'one_time' | 'subscription', quantity: number, reprice = false) {
  const fixtures: { id: string; baseURL: string; ownerUrl?: string; ownerUrlFile?: string }[] =
    JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const host = fixtures.find(entry => entry.id === configuration && entry.baseURL === baseURL);
  const connectionString = host?.ownerUrlFile ? (await readFile(host.ownerUrlFile, 'utf8')).trim() : host?.ownerUrl;
  if (!connectionString) throw new Error('starter_care_browser_fixture_required');
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    const config = selectConfiguration(configuration);
    const { baseUnitMinor, revision, row } = await observeBasePriceEvidence(db, {
      configuration,
      sku,
      mode,
      quantity,
      variantId: demoIdentifier(config, 'sku', sku),
      priceListId: demoIdentifier(config, 'price-list', config.market.currency),
      basePriceEntryId: demoIdentifier(config, 'price', sku + ':one_time'),
      storeMarker: storeMarker(config),
      country: config.market.country,
      currency: config.market.currency,
      channel: config.quote.policy.channel,
      reprice,
    });
    return { baseUnitMinor, revision, digest: createHash('sha256').update(JSON.stringify(row)).digest('hex') };
  } finally {
    await db.end();
  }
}

function readCases(source: string | undefined, configuration: string) {
  const config = selectConfiguration(configuration);
  return { profile: readCommerceExpectations(source, config), config };
}

function checkBasePrice(row: { id: string; baseUnitMinor: number }, price: { baseUnitMinor: number }) {
  expect(price.baseUnitMinor, row.id + ' stale_effective_price').toBe(row.baseUnitMinor);
}

const notSold = (configuration: string, mode: 'one_time' | 'subscription') => !sellsMode(selectConfiguration(configuration), mode);

test('commerce expectations reject profiles with only larger one-time carts', async ({ baseURL }, info) => {
  expect(baseURL).toBeDefined();
  const configuration = info.project.name;
  test.skip(notSold(configuration, 'one_time'), 'This store sells no one-time purchases.');
  const source = await expectationsSource();
  const { profile, config } = readCases(source, configuration);
  for (const row of profile.cases) {
    if (row.mode === 'one_time') row.quantity = config.offer.minUnits + 1;
  }
  const larger = JSON.stringify({ schemaVersion: 1, profiles: { [configuration]: profile } });
  expect(() => readCases(larger, configuration)).toThrow('commerce_minimum_one_time_required');
});

test('commerce expectations reject stale dates and a changed price at the same policy revision', async ({ baseURL }, info) => {
  const configuration = info.project.name;
  const source = await expectationsSource();
  const { config, profile: { cases } } = readCases(source, configuration);
  const stale = JSON.parse(source!);
  stale.profiles[configuration].asOf = new Date(Date.parse(config.quote.policy.effectiveFrom) - 1).toISOString();
  expect(() => readCases(JSON.stringify(stale), configuration)).toThrow('stale_offer_clock');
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
    test.skip(notSold(configuration, mode), `This store does not sell ${mode}.`);
    const source = await expectationsSource();
    const { profile, config } = readCases(source, configuration);
    for (const row of profile.cases.filter(item => item.mode === mode)) {
      const { id, sku, quantity, cadenceDays } = row;
      const price = await priceEvidence(baseURL!, configuration, sku, mode, quantity);
      checkBasePrice(row, price);
      expect(price.revision, id + ' effective policy').toBe(profile.offerRevision);
      // A fresh product page quotes the minimum quantity before a shopper selects a cart.
      if (checksProductScreenPrice(config, row)) {
        const product = config.offer.products.find(item => item.sku === sku);
        if (!product) throw new Error(`${id}: product_screen_missing ${sku}`);
        const locale = config.market.defaultLocale;
        await page.goto(productPath(product.slug, locale));
        const display = new Intl.NumberFormat(locale, { style: 'currency', currency: profile.currency })
          .format(row.unitMinor / 100);
        const priceText = page.locator('[data-openlup-value="unit_price"]');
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
      const digest = createHash('sha256').update(source!).digest('hex');
      info.annotations.push({ type: 'commerce-expectation', description: JSON.stringify({
        configuration, id, mode, sku, quantity, currency, priceDigest: price.digest, unitMinor: lines[0].unitMinor,
        shippingMinor, discountMinor, taxMinor, totalMinor, offerRevision: profile.offerRevision, digest,
      }) });
    }
  });
}
