import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Response } from '@playwright/test';
import { storefrontAnchor } from '@openlup/platform/storefront';
import pg from 'pg';
import { readClientUnit } from '../client-unit.mjs';
import { dispatchAction, pendingBindings } from '../host/bindings.ts';
import { copy } from '../owned/copy.ts';
import { buildDemoSeed } from '../owned/demo-seed.ts';
import { market } from '../owned/market.config.ts';
import { quoteCopy } from '../owned/quote-copy.ts';
import { configurations } from '../owned/store.config.ts';
import type { OfferQuote } from '../shared/offer.ts';
import { routes } from '../shared/routes.ts';
import { fillBuyer } from './buyer.ts';

type Money = { amountMinor: number; currency: string };
const locale = market.defaultLocale;
const labels = copy[locale];
const createPath = '**/api/actions/checkout.create';
const reviewPath = '**/api/actions/offer.validate';
const priceChanged = { ok: false, code: 'starter_quote_price_changed' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function isCheckoutReview(response: Response) {
  return response.url().endsWith('/api/actions/offer.validate') && response.request().postDataJSON().firstName;
}

// Match the unit served by the local database recipe, including direct runs outside CI.
const checkoutClient = readClientUnit() ? 'owned' : 'managed';
const clients = [['managed', ''], ['owned', 'owned client: ']] as const;
type Client = typeof clients[number][0];
const skipUnless = (client: Client) => test.skip(checkoutClient !== client,
  client === 'owned' ? 'Requires the scaffolded client.' : 'The scaffolded client serves checkout.');

/** The checkout controls by label on the managed page, and by storefront anchor on the owned page. */
function controls(page: Page, client: Client) {
  const { action, attribute, field } = storefrontAnchor;
  const anchored = (name: string) => page.locator(`[${attribute.field}="${name}"]`);
  const submit = client === 'owned' ? page.locator(`[${attribute.action}="${action.place_order}"]`)
    : page.getByRole('button', { name: labels.placeOrder, exact: true });
  return client === 'owned'
    ? { consent: anchored(field.terms_accepted), submit, city: anchored(field.city), email: anchored(field.email), form: page.locator('form').filter({ has: submit }) }
    : { consent: anchored(field.terms_accepted), submit, city: page.getByLabel(labels.city, { exact: true }),
      email: page.getByLabel(labels.email, { exact: true }), form: page.locator('form').filter({ has: submit }) };
}

async function checkout(page: Page, quantity: number, mode: 'one_time' | 'subscription' = 'one_time', client: Client = 'managed', country?: string) {
  if (client === 'owned') {
    const declaration = JSON.parse(await readFile('owned/storefront-proof.json', 'utf8'));
    const entry = new URL(declaration.routes.selectionEntry[mode], 'http://starter.test');
    const line = entry.searchParams.get('line')!.replace(/:\d+$/u, `:${quantity}`);
    entry.searchParams.set('line', line);
    await page.goto(routes.cart[locale] + entry.search);
    const { action, attribute, field } = storefrontAnchor;
    await page.locator(`[${attribute.state}]`).waitFor({ state: 'visible' });
    if (mode === 'subscription') {
      const box = page.locator(`[${attribute.field}="${field.terms_accepted}"]`);
      if (await box.count()) await box.check();
    }
    await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
    await page.waitForURL(url => url.pathname === routes.checkout[locale]);
    const us = country === 'US';
    const expectedPostal = us ? '10001' : '00-001';
    const checked = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().postalCode === expectedPostal);
    for (const [name, value] of [
      [field.email, 'customer@example.test'], [field.first_name, 'Example'], [field.last_name, 'Buyer'], [field.phone, '+48500100200'],
      [field.address_line1, '12 Main Street'], [field.city, 'Example City'], ...(us ? [[field.address_region, 'NY']] : []),
      [field.postal_code, expectedPostal],
    ] as const) await page.locator(`[${attribute.field}="${name}"]`).fill(value);
    await page.locator(`[${attribute.field}="${field.postal_code}"]`).blur();
    const review = await (await checked).json();
    expect(review.ok).toBe(true);
    return review.value as OfferQuote & { expectedTotal?: Money };
  }
  await page.goto(routes.builder[locale]);
  await page.getByRole('spinbutton').first().fill(String(quantity));
  await page.getByLabel(labels.purchaseMode, { exact: true }).selectOption(mode);
  await page.getByRole('button', { name: labels.addBox, exact: true }).click();
  await page.getByRole('button', { name: labels.checkout, exact: true }).click();
  const checked = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().postalCode);
  await fillBuyer(page, 'customer@example.test');
  const review = await (await checked).json();
  expect(review.ok).toBe(true);
  return review.value as OfferQuote & { expectedTotal?: Money };
}

function renderedTotal(page: Page, { amountMinor, currency }: Money, client: Client = 'managed') {
  const money = new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amountMinor / 100);
  if (client === 'owned') return expect(page.locator(`[${storefrontAnchor.attribute.value}="${storefrontAnchor.value.payable_total}"]`)).toHaveText('Total' + money);
  return expect(page.locator('.summary dl > div').filter({ has: page.getByText(labels.total, { exact: true }) }))
    .toHaveText(labels.total + money);
}

test('one-time checkout preview displays its estimate and gates repeated submits', async ({ page }, info) => {
  skipUnless('managed');
  const config = configurations[info.project.name]!;
  let reviews = 0;
  let creates = 0;
  await page.route(reviewPath, async route => {
    const input = route.request().postDataJSON();
    if (!input.firstName) return route.continue();
    reviews++;
    const estimate = await dispatchAction(pendingBindings(), 'offer.validate', input,
      { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'preview-fixture' });
    await route.fulfill({ json: estimate });
  });
  await page.route(createPath, route => { creates++; return route.abort(); });

  const estimate = await checkout(page, config.offer.minUnits);
  const message = page.getByText('Checkout requires the installed store host.', { exact: true });
  const consent = page.getByText(labels.termsAccept, { exact: true });
  const submit = page.getByRole('button', { name: labels.placeOrder, exact: true });
  await renderedTotal(page, { amountMinor: estimate.totalMinor, currency: estimate.currency });
  await expect(message).toBeVisible();
  await expect(consent).toBeHidden();
  await expect(submit).toBeDisabled();
  const reviewed = reviews;
  for (let click = 0; click < 3; click++) await submit.evaluate((button: HTMLButtonElement) => button.click());
  await expect(message).toHaveCount(1);
  await expect(consent).toBeHidden();
  await expect(page.getByText(quoteCopy[locale].refresh)).toHaveCount(0);
  expect(reviews).toBe(reviewed);
  expect(creates).toBe(0);
});

for (const finish of ['replay', 'terminal start-over'] as const) test(`one-time checkout isolates the reviewed total after ${finish}`, async ({ page, baseURL }, info) => {
  skipUnless('managed');
  const fixtures: { id: string; baseURL: string; ownerUrl: string }[] =
    JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const fixture = fixtures.find(row => row.id === info.project.name && row.baseURL === baseURL);
  if (!fixture) throw new Error('starter_checkout_browser_fixture_required');
  const config = configurations[fixture.id]!;
  const seed = buildDemoSeed(config);
  const sku = seed.skus.find(row => row.sku === config.offer.products[0]!.sku)!;
  const price = seed.prices.find(row => row.variant_id === sku.id && row.mode === 'one_time')!;
  const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
  const reprice = async (amount: number) => {
    expect((await owner.query('UPDATE public.price_entries SET unit_price_minor=$2 WHERE id=$1', [price.id, amount])).rowCount).toBe(1);
  };
  const orders = async () => (await owner.query<{ id: string }>('SELECT id FROM public.commerce_orders ORDER BY id')).rows.map(row => row.id);

  try {
    const before = await orders();
    const original = (await checkout(page, config.offer.minUnits)).expectedTotal!;
    await renderedTotal(page, original);
    const consent = page.getByLabel(labels.termsAccept);
    const submit = page.getByRole('button', { name: labels.placeOrder, exact: true });
    const city = page.getByLabel(labels.city, { exact: true });
    const originalCity = await city.inputValue();
    const sent: { body: string; key: string }[] = [];
    let committedOrderRef: string | undefined;
    await page.route(createPath, async route => {
      sent.push({ body: route.request().postData()!, key: route.request().headers()['idempotency-key']! });
      // The page repeats a lost create once by itself; that repeat is lost before the host.
      if (sent.length === 2) return route.abort();
      if (sent.length > 2) return route.continue();
      const upstream = await route.fetch();
      const body = await upstream.json();
      if (body.ok) committedOrderRef = body.value.orderRef;
      await route.abort();
    });

    await consent.check();
    await submit.click();
    await expect(page.getByText('starter_transport_unavailable')).toBeVisible();
    expect(JSON.parse(sent[0]!.body).expectedTotal).toEqual(original);
    expect(committedOrderRef).toEqual(expect.any(String));
    const committed = await orders();
    expect(committed.filter(id => !before.includes(id))).toEqual([committedOrderRef]);

    expect(sent[1]).toEqual(sent[0]);
    if (finish === 'terminal start-over') {
      await page.locator('[data-openlup-action="start_over"]').click();
      await expect.poll(async () => (await owner.query('SELECT status FROM public.commerce_orders WHERE id=$1', [committedOrderRef])).rows[0].status).toBe('cancelled');
    }

    let revised = original;
    await reprice(price.unit_price_minor + 137);
    for (const value of [originalCity + ' Edited', originalCity]) {
      const changed = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().city === value);
      await city.fill(value);
      await city.blur();
      const review = await (await changed).json();
      expect(review.ok).toBe(true);
      expect(review.value.expectedTotal.amountMinor).not.toBe(original.amountMinor);
      revised = review.value.expectedTotal;
      await renderedTotal(page, revised);
    }
    await expect(consent).not.toBeChecked();
    await submit.click();
    await expect(page.getByText(quoteCopy[locale].refresh)).toBeVisible();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(await orders()).toEqual(committed);

    await consent.check();
    if (finish === 'terminal start-over') {
      await reprice(price.unit_price_minor);
      const reservations = async () => (await owner.query('SELECT count(*)::int AS count FROM public.fulfillment_inventory_reservations')).rows[0].count;
      const beforeAttempt = await reservations();
      const answered = page.waitForResponse(row => row.url().endsWith('/api/actions/checkout.create'));
      await submit.click();
      const fresh = await (await answered).json();
      expect(sent[2]!.key).not.toBe(sent[0]!.key);
      expect(JSON.parse(sent[2]!.body).expectedTotal).toEqual(revised);
      expect(fresh).toEqual(priceChanged);
      expect(await orders()).toEqual(committed);
      expect(await reservations()).toBe(beforeAttempt);
      return;
    }
    const retried = page.waitForResponse(row => row.url().endsWith('/api/actions/checkout.create'));
    await submit.click();
    const { ok, replayed, value } = await (await retried).json();
    expect(await orders()).toEqual(committed);
    expect(sent).toEqual([sent[0], sent[0], sent[0]]);
    expect({ ok, replayed, orderRef: value?.orderRef }).toEqual({ ok: true, replayed: true, orderRef: committedOrderRef });
  } finally {
    try { await reprice(price.unit_price_minor); }
    finally { await owner.end(); }
  }
});

for (const [client, prefix] of clients) for (const outcome of ['changed total', 'same total', 'stale refusal', 'uncertain retry', 'failed refresh'] as const) {
  // The owned checkout repeats the review-to-create reprice; the other outcomes are the managed page's.
  if (client === 'owned' && outcome !== 'changed total') continue;
  test(`${prefix}one-time checkout reconfirms after ${outcome}`, async ({ page, baseURL }, info) => {
    skipUnless(client);
    const fixtures: { id: string; baseURL: string; ownerUrl: string }[] =
      JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
    const fixture = fixtures.find(row => row.id === info.project.name && row.baseURL === baseURL);
    if (!fixture) throw new Error('starter_checkout_browser_fixture_required');
    const config = configurations[fixture.id]!;
    const seed = buildDemoSeed(config);
    const sku = seed.skus.find(row => row.sku === config.offer.products[0]!.sku)!;
    const price = seed.prices.find(row => row.variant_id === sku.id && row.mode === 'one_time')!;
    const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
    const reprice = async (amount: number) => {
      const result = await owner.query('UPDATE public.price_entries SET unit_price_minor=$2 WHERE id=$1', [price.id, amount]);
      expect(result.rowCount).toBe(1);
    };
    const effects = async () => (await owner.query(`SELECT
      (SELECT count(*) FROM public.clients) AS clients,
      (SELECT count(*) FROM public.commerce_checkout_attempt_ledger) AS attempts,
      (SELECT count(*) FROM public.commerce_orders) AS orders,
      (SELECT count(*) FROM public.commerce_order_items) AS items,
      (SELECT count(*) FROM public.commerce_order_draft_receipts) AS receipts,
      (SELECT count(*) FROM public.commerce_settlement_intents) AS intents,
      (SELECT count(*) FROM public.commerce_destination_bindings) AS destinations,
      (SELECT count(*) FROM public.fulfillment_inventory_reservations) AS reservations,
      (SELECT count(*) FROM public.commerce_promotion_claims) AS claims,
      (SELECT count(*) FROM public.outbox_events) AS events`)).rows[0];

    const release = deferred<void>();
    try {
      const before = await effects();
      const original = (await checkout(page, config.offer.minUnits, 'one_time', client, config.market.country)).expectedTotal!;
      await renderedTotal(page, original, client);
      const { consent, submit, form, city } = controls(page, client);
      const originalCity = await city.inputValue();
      const response = deferred<unknown>();
      const sent: { body: string; key: string }[] = [];
      const refusedAttempt = outcome === 'uncertain retry' ? 2 : 1;
      await page.route(createPath, async route => {
        const body = route.request().postData()!;
        const key = route.request().headers()['idempotency-key']!;
        sent.push({ body, key });
        if (outcome === 'uncertain retry' && sent.length === 1) {
          await route.abort();
        } else if (sent.length === refusedAttempt) {
          const upstream = await route.fetch();
          const body = await upstream.json();
          response.resolve({ status: upstream.status(), body: body.ok ? { ok: true } : body });
          await release.promise;
          await route.fulfill({ response: upstream });
        } else {
          await route.continue();
        }
      });

      await reprice(price.unit_price_minor + 137);
      await consent.check();
      await submit.click();
      // After an uncertain retry's lost create, the page's automatic repeat is the held, refused attempt.
      expect(await response.promise).toEqual({ status: 409, body: priceChanged });
      expect(JSON.parse(sent[0]!.body).expectedTotal).toEqual(original);
      expect(await effects()).toEqual(before);
      if (outcome === 'uncertain retry') expect(sent[1]).toEqual(sent[0]);

      // Even a programmatic repeat while the response is held cannot create again.
      await form.dispatchEvent('submit');
      expect(sent).toHaveLength(refusedAttempt);

      if (outcome === 'changed total') {
        const { expectedTotal: _expectedTotal, ...input } = JSON.parse(sent[0]!.body);
        const headers = { Origin: baseURL!, 'X-Starter-Request': '1' };
        const latest = await page.request.post('/api/actions/offer.validate', {
          data: input, headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
        });
        const reviewed = await latest.json();
        expect(reviewed.ok).toBe(true);
        const wrongCurrency = { ...reviewed.value.expectedTotal, currency: original.currency === 'USD' ? 'EUR' : 'USD' };
        for (const [data, code] of [
          [input, 'starter_expected_total_required'],
          [{ ...input, expectedTotal: wrongCurrency }, 'starter_quote_price_changed'],
        ] as const) {
          const invalid = await page.request.post('/api/actions/checkout.create', {
            data, headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
          });
          expect(invalid.status()).toBe(409);
          expect(await invalid.json()).toEqual({ ok: false, code });
          expect(await effects()).toEqual(before);
        }
      }

      if (outcome === 'same total') await reprice(price.unit_price_minor);
      if (outcome === 'stale refusal' || outcome === 'uncertain retry') {
        for (const value of [originalCity + ' Edited', originalCity]) {
          const edited = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().city === value);
          await city.fill(value);
          await city.blur();
          const reviewed = await (await edited).json();
          expect(reviewed.ok).toBe(true);
          await renderedTotal(page, reviewed.value.expectedTotal, client);
        }
        await consent.check();
      }

      if (outcome === 'failed refresh') {
        await page.route(reviewPath, route => route.fulfill({ status: 409, json: { ok: false, code: 'base_price_not_found' } }));
      }
      const refresh = page.waitForResponse(isCheckoutReview);
      release.resolve();
      const automatic = await refresh;
      let refreshed = await automatic.json();
      await expect(consent).not.toBeChecked();
      // The managed page validates the form on submit; the owned page waits for fresh assent.
      if (client === 'owned') await expect(submit).toBeDisabled();
      else await expect(submit).toBeEnabled();
      if (outcome === 'failed refresh') {
        expect(refreshed).toEqual({ ok: false, code: 'base_price_not_found' });
        await expect(page.getByText(quoteCopy[locale].unavailable)).toBeVisible();
        await expect(page.locator('.summary')).toHaveCount(0);
        await page.unroute(reviewPath);
        const retry = page.waitForResponse(isCheckoutReview);
        await submit.click();
        const retried = await retry;
        expect(retried.request().postDataJSON()).toEqual(automatic.request().postDataJSON());
        refreshed = await retried.json();
        await expect(city).toHaveValue(originalCity);
        await expect(consent).not.toBeChecked();
        expect(sent).toHaveLength(refusedAttempt);
        expect(await effects()).toEqual(before);
      }

      expect(refreshed.ok).toBe(true);
      const current: Money = refreshed.value.expectedTotal;
      if (outcome === 'same total') expect(current).toEqual(original);
      else expect(current.amountMinor).not.toBe(original.amountMinor);
      await renderedTotal(page, current, client);
      await form.dispatchEvent('submit');
      expect(sent).toHaveLength(refusedAttempt);
      expect(await effects()).toEqual(before);

      await consent.check();
      const created = page.waitForResponse(row => row.url().endsWith('/api/actions/checkout.create'));
      await submit.click();
      expect(await (await created).json()).toMatchObject({ ok: true, value: { total: current } });
      expect(sent).toHaveLength(refusedAttempt + 1);
      const fresh = sent.at(-1)!;
      // The checkout keeps one key per purchase; a refusal that wrote nothing does not end it.
      expect(fresh.key).toBe(sent[0]!.key);
      expect(JSON.parse(fresh.body).expectedTotal).toEqual(current);
      if (outcome === 'same total') expect(fresh.body).toBe(sent[0]!.body);
      expect(Number((await effects()).orders)).toBe(Number(before.orders) + 1);
    } finally {
      release.resolve();
      try { await reprice(price.unit_price_minor); }
      finally { await owner.end(); }
    }
  });
}

for (const [client, prefix] of clients) test(`${prefix}subscription checkout refuses a total that moved after review and needs fresh assent before one order`, async ({ page, baseURL }, info) => {
  skipUnless(client);
  const fixtures: { id: string; baseURL: string; ownerUrl: string }[] =
    JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const fixture = fixtures.find(row => row.id === info.project.name && row.baseURL === baseURL);
  if (!fixture) throw new Error('starter_checkout_browser_fixture_required');
  const config = configurations[fixture.id]!;
  const seed = buildDemoSeed(config);
  const sku = seed.skus.find(row => row.sku === config.offer.products[0]!.sku)!;
  const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
  // The installed price the selected subscription row reads: its own subscription entry, or the base entry its
  // subscription price derives from when the installation keeps none.
  const rows = (await owner.query<{ id: string; mode: string; unit_price_minor: number }>(
    'SELECT id,mode,unit_price_minor FROM public.price_entries WHERE variant_id=$1 AND active ORDER BY id', [sku.id])).rows;
  const price = rows.find(row => row.mode === 'subscription') ?? rows.find(row => row.mode === 'one_time');
  expect(price, JSON.stringify(rows)).toBeDefined();
  const reprice = async (amount: number) => {
    expect((await owner.query('UPDATE public.price_entries SET unit_price_minor=$2 WHERE id=$1', [price!.id, amount])).rowCount).toBe(1);
  };
  const effects = async () => (await owner.query(`SELECT
    (SELECT count(*) FROM public.clients) AS clients,
    (SELECT count(*) FROM public.commerce_checkout_attempt_ledger) AS attempts,
    (SELECT count(*) FROM public.commerce_orders) AS orders,
    (SELECT count(*) FROM public.commerce_order_items) AS items,
    (SELECT count(*) FROM public.commerce_order_draft_receipts) AS receipts,
    (SELECT count(*) FROM public.commerce_settlement_intents) AS intents,
    (SELECT count(*) FROM public.commerce_destination_bindings) AS destinations,
    (SELECT count(*) FROM public.fulfillment_inventory_reservations) AS reservations,
    (SELECT count(*) FROM public.commerce_promotion_claims) AS claims,
    (SELECT count(*) FROM public.outbox_events) AS events`)).rows[0];
  const call = async (operation: string, data: unknown) => (await page.request.post(`/api/actions/${operation}`, {
    data, headers: { Origin: baseURL!, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() } })).json();

  try {
    // A buyer with a paid subscription gets a valid term-less quote, so no signed acquisition acceptance is checked
    // before the reviewed total.
    const email = `classic-${randomUUID()}@example.test`;
    const prior = { email, locale, configuration: config.id, acquisitionCapability: 'subscription-acquisition.v1', country: config.market.country,
      termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
      line1: '1 Example Lane', city: 'Example City', postalCode: config.market.country === 'US' ? '10001' : '00-001',
      ...(config.market.country === 'US' ? { subdivisionCode: 'NY' } : {}),
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku: sku.sku, quantity: config.offer.minUnits }] } };
    const priorQuote = await call('offer.validate', prior);
    expect(priorQuote.ok).toBe(true);
    const priorOrder = await call('checkout.create', { ...prior, ...priorQuote.value.renewalNotice, quoteAcceptance: priorQuote.value.quoteAcceptance, expectedTotal: priorQuote.value.expectedTotal });
    expect(priorOrder.ok).toBe(true);
    expect((await call('payment.simulate', { orderRef: priorOrder.value.orderRef, token: priorOrder.value.token, outcome: 'captured' })).ok).toBe(true);

    await checkout(page, config.offer.minUnits, 'subscription', client, config.market.country);
    const { consent, submit, form, email: field } = controls(page, client);
    const classic = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().email === email);
    await field.fill(email);
    await field.blur();
    const review = await (await classic).json();
    expect(review.ok).toBe(true);
    expect(review.value.acquisitionTerms).toBeUndefined();
    expect(review.value.quoteAcceptance).toBeNull();
    const original: Money = review.value.expectedTotal;
    expect(review.value.renewalSchedule.regularTotalMinor).toBe(review.value.subtotalMinor + review.value.shippingMinor);
    await expect(page.locator('[data-rosca-disclosure-text]')).toHaveText(review.value.renewalNotice.renderedDisclosure);
    await renderedTotal(page, original, client);

    const before = await effects();
    const sent: { body: string; key: string }[] = [];
    const refused = deferred<{ status: number; body: unknown }>();
    let automatic: Promise<Response> | undefined;
    await page.route(createPath, async route => {
      sent.push({ body: route.request().postData()!, key: route.request().headers()['idempotency-key']! });
      if (sent.length > 1) return route.continue();
      // Held after the last equivalent review: the price moves, then the untouched request goes on to the host.
      await reprice(price!.unit_price_minor + 137);
      const upstream = await route.fetch();
      refused.resolve({ status: upstream.status(), body: await upstream.json() });
      // The review the refusal starts, registered before the page sees the refusal.
      automatic = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().email === email);
      await route.fulfill({ response: upstream });
    });

    await consent.check();
    await submit.click();
    expect(await refused.promise).toEqual({ status: 409, body: priceChanged });
    expect(JSON.parse(sent[0]!.body).expectedTotal).toEqual(original);
    expect(await effects()).toEqual(before);

    // The refusal re-reviews: the moved price is shown and assent is withdrawn; nothing is created before fresh assent.
    const refreshed = await (await automatic!).json();
    expect(refreshed.ok).toBe(true);
    const current: Money = refreshed.value.expectedTotal;
    expect(current.amountMinor).not.toBe(original.amountMinor);
    await renderedTotal(page, current, client);
    await expect(consent).not.toBeChecked();
    // A subscription submit waits for assent; even a programmatic submit sends nothing.
    await expect(submit).toBeDisabled();
    await form.dispatchEvent('submit');
    expect(sent).toHaveLength(1);
    expect(await effects()).toEqual(before);

    await consent.check();
    const created = page.waitForResponse(row => row.url().endsWith('/api/actions/checkout.create'));
    await submit.click();
    const order = await (await created).json();
    expect(order).toMatchObject({ ok: true, value: { total: current } });
    expect(sent).toHaveLength(2);
    // One key for the purchase: the refusal wrote nothing and did not end it.
    expect(sent[1]!.key).toBe(sent[0]!.key);
    expect(JSON.parse(sent[1]!.body).expectedTotal).toEqual(current);
    expect(Number((await effects()).orders)).toBe(Number(before.orders) + 1);
    const read = await call('checkout.read', { orderRef: order.value.orderRef, token: order.value.token });
    expect(read).toMatchObject({ ok: true, value: { orderRef: order.value.orderRef, status: 'pending_payment' } });
  } finally {
    try { await reprice(price!.unit_price_minor); }
    finally { await owner.end(); }
  }
});

for (const [client, prefix] of clients) test(`${prefix}subscription review keeps the second and regular charges through settlement`, async ({ page, baseURL }, info) => {
  skipUnless(client);
  test.skip(info.project.name !== 'supplements', 'Amounts belong to the supplements demo.');
  const fixtures: { id: string; baseURL: string; ownerUrl: string }[] =
    JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const fixture = fixtures.find(row => row.id === info.project.name && row.baseURL === baseURL);
  if (!fixture) throw new Error('starter_checkout_browser_fixture_required');
  const owner = new pg.Pool({ connectionString: fixture.ownerUrl });
  try {
    for (const [quantity, days, today, second, regular] of [[1, 56, 6384, 7392, 7970], [3, 56, 19152, 22176, 23910], [1, 28, 6384, 7392, 7970]] as const) {
      const language = days === 28 ? 'pl' : 'en';
      const selection = `?mode=subscription&cadence=${days}&line=ASTER-DAWN-60:${quantity}&line=ASTER-NOON-60:${quantity}`;
      const email = `review-${randomUUID()}@example.test`;
      const checked = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().email === email
        && row.request().postDataJSON().postalCode === '00-001');
      await page.goto(routes.checkout[language] + selection);
      const { action, attribute, field } = storefrontAnchor;
      const input = (key: string) => page.locator(`[${attribute.field}="${key}"]`);
      for (const [name, value] of [
        [field.first_name, 'Example'], [field.last_name, 'Buyer'], [field.phone, '555123456'],
        [field.address_line1, '12 Main Street'], [field.city, 'Example City'], [field.postal_code, '00-001'], [field.email, email],
      ] as const) await input(name).fill(value);
      await input(field.email).blur();
      const quote = (await (await checked).json()).value;
      expect(quote).toMatchObject({ totalMinor: today, secondTotalMinor: second, cadenceDays: days,
        renewalSchedule: { nextTotalMinor: second, regularTotalMinor: regular, regularCadenceDays: 28 } });
      const terms = page.locator('[data-rosca-disclosure-text]');
      const money = (minor: number) => new Intl.NumberFormat(language, { style: 'currency', currency: 'XTS' }).format(minor / 100);
      for (const amount of [today, second, regular]) await expect(terms).toContainText(money(amount));
      await expect(terms).toHaveText(quote.renewalNotice.renderedDisclosure);
      await expect(terms).toContainText(language === 'pl' ? 'co 28 dni' : 'every 28 days thereafter');
      await expect(page.locator('[data-regular-charge]')).toContainText(money(regular));
      await expect(input(field.terms_accepted)).not.toBeChecked();
      await input(field.terms_accepted).check();
      const creation = page.waitForResponse(row => row.url().endsWith('/api/actions/checkout.create'));
      await page.locator(`[${attribute.action}="${action.place_order}"]`).click();
      const created = await creation;
      expect(created.request().postDataJSON()).toMatchObject(quote.renewalNotice);
      const order = await created.json();
      expect(order.ok).toBe(true);
      const response = await page.request.post('/api/actions/payment.simulate', {
        headers: { Origin: baseURL!, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
        data: { orderRef: order.value.orderRef, token: order.value.token, outcome: 'captured' },
      });
      expect(await response.json()).toMatchObject({ ok: true, value: { status: 'paid' } });
      const rows = await owner.query(`SELECT a.cadence_days, o.metadata#>>'{quoteSnapshot,quote,context,termsDisclosure,renderedDisclosure}' AS rendered,
        (SELECT count(*)::int FROM public.subscription_terms_acceptances t WHERE t.order_id=o.id) AS accepted,
        (SELECT sum(unit_amount_minor*quantity)::int FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=a.subscription_id) AS basis
        FROM public.commerce_orders o JOIN public.subscription_activations a ON a.order_id=o.id WHERE o.id=$1`, [order.value.orderRef]);
      expect(rows.rows).toEqual([{ cadence_days: days, rendered: quote.renewalNotice.renderedDisclosure, accepted: 1, basis: regular }]);
      await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
    }
  } finally { await owner.end(); }
});

// Disposable opt-in profile only. Both clients use the same staged order, worker and persisted receipts.
for (const [client, prefix] of clients) test(`${prefix}mixed checkout renews just the recurring unit twice`, async ({ page, baseURL }, info) => {
  skipUnless(client);
  const config = configurations.supplements!;
  test.skip(info.project.name !== 'supplements' || config.offer.purchaseSelectionVersion !== 2,
    'Requires the mixed supplements profile with sandbox renewals and no acquisition campaign.');
  const fixtures: { id: string; baseURL: string; ownerUrl: string; runtimeUrl: string }[] =
    JSON.parse(await readFile('.context/care-browser/fixtures.json', 'utf8'));
  const material = fixtures.find(row => row.id === info.project.name && row.baseURL === baseURL);
  if (!material?.runtimeUrl || !baseURL?.startsWith('http://127.0.0.1:')) throw new Error('starter_checkout_browser_fixture_required');
  const { runScheduledRenewal } = await import('../host/scheduled-renewal.ts');
  const { action, attribute, field } = storefrontAnchor;
  const input = (key: string) => page.locator(`[${attribute.field}="${key}"]`);
  const email = `mixed-${randomUUID()}@example.test`;
  const selection = '?mode=per_line&cadence=28&line=a:subscription:ASTER-DAWN-60:1&line=b:one_time:ASTER-DAWN-60:1&line=c:one_time:ASTER-NOON-60:1';
  const save = async (label: string) => {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: `.context/${client}-mixed-${label}.png`, fullPage: true });
  };
  await page.setViewportSize({ width: 320, height: 800 });
  if (client === 'managed') {
    await page.goto(routes.cart[locale] + selection);
    const lineMode = (key: string) => page.locator(`[data-line-key="${key}"] select[data-line-mode]`);
    await expect(lineMode('b')).toHaveValue('one_time');
    await lineMode('c').selectOption('subscription');
    await expect(lineMode('a')).toHaveValue('subscription');
    await expect(lineMode('b')).toHaveValue('one_time');
    await lineMode('c').selectOption('one_time');
    await expect(page.locator('[data-plan-cadence]')).toHaveValue('28');
    await save('cart');
    const review = page.locator('main input[type=checkbox]');
    if (await review.count()) await review.first().check();
    await page.getByRole('button', { name: labels.checkout, exact: true }).click();
  } else {
    await page.goto(routes.checkout[locale] + selection);
    await expect(input(field.email)).toBeVisible();
    await page.reload();
  }
  const checked = page.waitForResponse(row => isCheckoutReview(row) && row.request().postDataJSON().email === email
    && row.request().postDataJSON().postalCode === '00-001');
  for (const [name, value] of [
    [field.first_name, 'Example'], [field.last_name, 'Buyer'], [field.phone, '555123456'],
    [field.address_line1, '12 Main Street'], [field.city, 'Example City'], [field.postal_code, '00-001'], [field.email, email],
  ] as const) await input(name).fill(value);
  await input(field.email).blur();
  const response = await (await checked).json();
  expect(response.ok, response.code).toBe(true);
  const quote = response.value;
  expect(quote).toMatchObject({ totalMinor: 12100, shippingMinor: 0,
    renewalSchedule: { nextTotalMinor: 4340, regularTotalMinor: 4340, regularCadenceDays: 28 } });
  for (const key of ['a','b','c']) await expect(page.locator(
    `[data-line-key="${key}"][data-purchase-mode="${key === 'a' ? 'subscription' : 'one_time'}"]`)).toBeVisible();
  await expect(page.locator('[data-rosca-disclosure-text]')).toHaveText(quote.renewalNotice.renderedDisclosure);
  await expect(input(field.terms_accepted)).not.toBeChecked();
  await save('review');
  await input(field.terms_accepted).check();
  const creation = page.waitForResponse(row => row.url().endsWith('/api/actions/checkout.create'));
  await page.locator(`[${attribute.action}="${action.place_order}"]`).click();
  const created = await creation;
  expect(created.request().postDataJSON().cart).toEqual(quote.purchaseSelection);
  const order = await created.json();
  expect(order.ok, order.code).toBe(true);
  const payment = () => page.request.post('/api/actions/payment.simulate', {
    headers: { Origin: baseURL, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
    data: { orderRef: order.value.orderRef, token: order.value.token, outcome: 'captured' },
  });
  expect(await (await payment()).json()).toMatchObject({ ok: true, value: { status: 'paid' } });
  // A second command cannot reuse the consumed sandbox continuation.
  expect(await (await payment()).json()).toMatchObject({ ok: false, code: 'starter_order_not_found' });
  const db = new pg.Pool({ connectionString: material.ownerUrl });
  try {
    const current = async () => (await db.query(`SELECT s.id,s.next_cycle_at FROM public.subscriptions s
      JOIN public.subscription_activations a ON a.subscription_id=s.id WHERE a.order_id=$1`, [order.value.orderRef])).rows;
    const active = await current();
    expect(active).toHaveLength(1);
    const retries = [];
    for (const cycle of [2,3]) {
      const before = (await current())[0].next_cycle_at.getTime();
      const run = async () => (await runScheduledRenewal(material.runtimeUrl, config, {
        now: () => new Date(before + 1000).toISOString(), diagnostics: true,
      })).diagnostics;
      expect(await run()).toMatchObject({ state: 'completed', updated: 1 });
      expect((await current())[0].next_cycle_at.getTime() - before).toBe(28 * 86400000);
      const replay = await run();
      expect(replay).toMatchObject({ state: 'idle' });
      retries.push({ cycle, state: replay?.state });
    }
    const cycles = (await db.query(`SELECT i.amount_minor::integer AS total,i.currency_code AS currency,
        (SELECT count(*)::int FROM public.commerce_settlement_intents p WHERE p.order_id=o.id AND p.status='settled') AS captures,
        (SELECT count(*)::int FROM public.subscription_terms_acceptances t WHERE t.order_id=o.id) AS consents,
        (SELECT jsonb_object_agg(units.sku,units.quantity) FROM
          (SELECT k.sku,sum(l.quantity) AS quantity FROM public.commerce_order_items l
            JOIN public.catalog_skus k ON k.id=l.sku_id WHERE l.order_id=o.id GROUP BY k.sku) AS units) AS purchased
      FROM public.subscription_cycles c JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id
      JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE c.subscription_id=$1 ORDER BY c.scheduled_at`,
    [active[0].id])).rows;
    expect(cycles).toEqual([
      { total: 12100, currency: 'XTS', captures: 1, consents: 1, purchased: { 'ASTER-DAWN-60': 2, 'ASTER-NOON-60': 1 } },
      ...[2,3].map(() => ({ total: 4340, currency: 'XTS', captures: 1, consents: 0, purchased: { 'ASTER-DAWN-60': 1 } })),
    ]);
    const { createPaidMailArtifacts, paidMailKey } = await import('../host/paid-mail-artifact.ts');
    const { createPrivateCapture } = await import('../host/private-capture.ts');
    const mailbox = createPaidMailArtifacts(createPrivateCapture());
    const events = (await db.query(`SELECT e.metadata->'commercePaidFactV1' AS fact,m.id AS receipt,m.status
      FROM public.subscription_cycles c JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id
      JOIN public.outbox_events e ON e.aggregate_id=o.id AND e.event_type='commerce.order.paid'
      JOIN public.outbox_events m ON m.aggregate_id=o.id AND m.event_type='commerce.order.paid.email'
      WHERE c.subscription_id=$1 ORDER BY c.scheduled_at`, [active[0].id])).rows;
    expect(events).toHaveLength(3);
    const purchases = [];
    for (const [index, row] of events.entries()) {
      expect(row.fact.state, row.fact.reason).toBe('complete');
      const { amountMinor, currency, purchaseKind, lines } = row.fact.event.data;
      const expected = [{ sku: 'ASTER-DAWN-60', quantity: 1, amountMinor: 3700 }];
      if (index === 0) expected.push({ sku: 'ASTER-DAWN-60', quantity: 1, amountMinor: 3900 },
        { sku: 'ASTER-NOON-60', quantity: 1, amountMinor: 4500 });
      expect(lines).toEqual(expected);
      expect([amountMinor, currency, purchaseKind, row.status]).toEqual([
        cycles[index].total, 'XTS', index === 0 ? 'subscription_initial' : 'renewal', 'processed',
      ]);
      const receipt = await mailbox.read(paidMailKey(row.receipt));
      expect(receipt?.orderId === 'order_' + row.fact.event.data.orderId).toBe(true);
      const body = receipt!.body;
      if (index === 0) {
        expect(body).toContain('Dawn — Every delivery');
        expect(body).toContain('Dawn — This order only');
        expect(body).toContain('Noon — This order only');
      } else {
        expect(body).toContain('Dawn');
        expect(body).not.toContain('Noon');
      }
      purchases.push({ amountMinor, currency, purchaseKind, lines, receipt: 'captured_locally' });
    }
    await writeFile(`.context/${client}-mixed.json`, JSON.stringify({
      client, selection: quote.purchaseSelection, activations: active.length, duplicatePaymentRefused: true, cycles, retries, purchases,
    }, null, 2));
  } finally { await db.end(); }
});
