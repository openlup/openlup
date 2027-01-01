import { smallestCart } from '../shared/offer.ts';
import { operations } from '../shared/api.ts';
import { routes } from '../shared/routes.ts';
import { expect, test, type Browser, type Page, type Request, type Route } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import type { StorefrontProofFile } from '@openlup/platform/lifecycle';
import { ACQUISITION_TERMS_CAPABILITY, commerceQuoteV2Schema } from '@openlup/platform/pricing';
import { formatAmount, storefrontAnchor, toDisplayAmount } from '@openlup/platform/storefront';
import { createPageHandle, runStorefrontScenario, storefrontFixtureStates, storefrontScenarios } from '@openlup/platform/storefront/testing';
import { purchaseRecordKey } from '../client/purchase.ts';
import { starterStorefrontCommands, starterStorefrontKeyHeader, storefrontBuildIdentity, storefrontTestTimeoutMs, unsoldModeCart, type StorefrontProof } from './storefront-proof-kit.ts';
import { bindOfflineCardElement, offlineCardModule } from './card-payment-element.ts';
import { buildSsrOffersBySku, createApplication } from '../host/server.ts';
import { createFixtureHost, readFixtureProof } from '../host/fixture-mode.ts';
import { projectStarterQuoteView } from '../host/quote-view.ts';
import { fixtureQuote } from '../host/fixture-quote.ts';
import { makeRenewalSchedule, renewalNotice } from '../host/quote-composition.ts';
import { copy } from '../owned/copy.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { demoConfigurations, demoStorefrontProof, selectDemoConfiguration } from '../test/fixtures/demo-store.ts';
import { parseSelectionEntry } from '../shared/selection-entry.ts';
import { stubFirst } from './route-stub.ts';
import { editorComponent, fixtureId } from './editor-component-fixtures.ts';
import { captureState, writeStatesSheet } from './states-sheet.ts';

test.skip(!existsSync(new URL('../owned/storefront-proof.json', import.meta.url)), 'Fixture journeys require the owned proof file.');
type Store = ReturnType<typeof selectConfiguration>;
type Host = Awaited<ReturnType<typeof openStore>>;
// The tests of the managed pages and host use the fixed demo store, so an owner's prices, products and purchase modes
// never change their result. The tests in "this store" open the store of this application.
const config: Store = selectDemoConfiguration();
const demoProof: StorefrontProof = { source: 'shipped', proofFile: demoStorefrontProof, digest: null, configuration: config.id, configurations: demoConfigurations };
const useDemoStore = ['--import', new URL('../test/fixtures/use-demo-store.ts', import.meta.url).href];
let host: Host;
let origin: string;
let states: { id: string; address: string }[];
// The store of this application. Read its purchase modes from the products, not through the host code under test.
let store: Store;
let storeProof: StorefrontProofFile;
let storeHost: Host;
// The store owns its texts, also when the products are the demonstration ones.
const ownedLabel = (key: 'shipping' | 'subtotal') => new RegExp(`^(?:${[copy.en, copy.pl].map(text => text[key].replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')).join('|')})$`, 'u');
const sells = (mode: 'one_time' | 'subscription') => store.offer.products.some(product => product.permittedPurchaseModes.includes(mode));

test.beforeAll(async () => {
  states = JSON.parse(execFileSync(process.execPath, ['lifecycle.mjs', 'preview', '--states', '--json'], { encoding: 'utf8' }));
  expect(states).toEqual(storefrontFixtureStates.map(({ clock: _clock, seed: _seed, ...state }) => ({
    ...state, address: `/api/fixtures/state/${state.id}`,
  })));
  host = await openStore(config);
  origin = host.base;
  storeProof = await readFixtureProof();
  store = selectConfiguration(storeProof.configurations[0]);
  storeHost = await openStore(store, storeProof);
});
test.afterAll(async () => { await Promise.all([host?.close(), storeHost?.close()]); });

async function openStore(store: Store, proof: StorefrontProofFile = demoStorefrontProof) {
  const directory = await mkdtemp(join(tmpdir(), 'openlup-fixture-proof-'));
  const proofFile = join(directory, 'storefront-proof.json');
  await writeFile(proofFile, JSON.stringify(proof));
  const fixture = await createFixtureHost(store, 'browse.default', pathToFileURL(proofFile)).finally(() => rm(directory, { recursive: true }));
  const server = createApplication(undefined, store, 0, { dataMode: 'fixture', fixture }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test port unavailable');
  return { base: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>(resolve => {
    server.close(() => resolve());
    // Playwright closes its pages after the hooks. Close their remaining connections now.
    server.closeAllConnections();
  }) };
}

test('owned client uses shared transport on a supplied build', async ({ page }) => {
  // Vite derives the output filename from the resolved HTML entry and the build root.
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'openlup-owned-client-browser-')));
  const source = join(directory, 'owned/client');
  const dist = join(directory, 'dist');
  try {
    await mkdir(source, { recursive: true });
    await symlink(fileURLToPath(new URL('../shared/', import.meta.url)), join(directory, 'shared'));
    await writeFile(join(source, 'index.html'), '<!doctype html><html><body><main>Loading</main><script type="module" src="/main.ts"></script></body></html>');
    await writeFile(join(source, 'main.ts'), `
      import { act, configuration } from '../../shared/transport.ts';
      import { isOperationValue, type OperationInput } from '../../shared/operation-types.ts';
      async function start() {
        const { config } = await configuration();
        const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('one_time'));
        if (!product) throw new Error('The store has no one-time product.');
        const cart: OperationInput<'offer.validate'>['cart'] = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
          lines: [{ sku: product.sku, quantity: Math.max(product.minQuantity ?? 1, config.offer.minUnits) }] };
        const answer = await act('offer.validate', { cart }, crypto.randomUUID());
        document.querySelector('main').textContent = answer.ok && isOperationValue('offer.validate', answer.value)
          ? 'Quote total: ' + answer.value.totalMinor : 'Quote unavailable';
      }
      void start();
    `);
    await build({ root: source, configFile: false, publicDir: false, build: { outDir: dist } });
    const child = spawn(process.execPath, [...useDemoStore, 'host/server.ts', '--configuration', config.id,
      '--listen', '127.0.0.1', '--port', '0', '--data-mode', 'fixture', '--static-root', dist]);
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    try {
      const address = await new Promise<string>((resolve, reject) => {
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += String(chunk); });
        child.once('error', reject);
        child.once('close', code => reject(new Error(`Fixture host closed (${code}): ${stderr}`)));
        lines.on('line', line => {
          const match = /^Fixture preview: (http:\/\/127\.0\.0\.1:[0-9]+)$/u.exec(line);
          if (match?.[1]) resolve(match[1]);
        });
      });
      const quote = page.waitForResponse(response => response.url().endsWith('/api/actions/offer.validate'));
      await page.goto(`${address}/api/fixtures/state/browse.default`);
      expect(await (await quote).json()).toMatchObject({ ok: true, value: { totalMinor: expect.any(Number) } });
      await expect(page.locator('main')).toHaveText(/^Quote total: \d+$/u);
      await expect(page.locator('[data-openlup-fixture-banner]')).toBeVisible();
      const raw = await page.evaluate(async () => {
        const response = await fetch('/api/actions/offer.validate', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() }, body: '{}' });
        return { status: response.status, answer: await response.json() };
      });
      expect(raw).toMatchObject({ status: 403, answer: { ok: false, code: 'starter_same_origin_required',
        fix: expect.stringContaining('shared/transport.ts'), docs: expect.stringContaining('/own-the-client.md') } });
    } finally {
      lines.close();
      child.kill();
      await closed;
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('fixture HTTP account and catalogue contracts preserve session and binding reach', async ({ request }) => {
  const post = (operation: string, data: Record<string, unknown>) => request.post(origin + '/api/actions/' + operation, {
    headers: { origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() }, data,
  });
  const accountRead = (body: Record<string, unknown>) => post('account.read', body);
  expect(await (await accountRead({ saveOfferFor: false })).json()).toEqual({ ok: false, code: 'customer_session_required' });
  expect((await request.get(origin + '/api/fixtures/state/account.signed_in', { maxRedirects: 0 })).status()).toBe(303);
  const read = await accountRead({});
  expect(read.status()).toBe(200);
  const { value } = await read.json();
  expect(value.subscriptionEditors).toHaveLength(1);
  const [{ subscriptionId, lines }] = value.subscriptionEditors;
  expect(lines[0].sku).toBe(config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription'))?.sku);
  expect(await (await accountRead({ saveOfferFor: subscriptionId })).json()).toEqual({
    ok: true, value: { ...value, saveOffer: null },
  });
  expect(await (await post('account.paymentMethodSetup', {})).json()).toEqual({
    ok: true, value: { status: 'unconfigured', reasonCode: 'native_prepared_attempt_store_unsupported' },
  });
  expect((await (await post('account.paymentMethods', {})).json()).value.setupAvailable).toBe(false);
  expect(await (await accountRead({ saveOfferFor: 'foreign-subscription' })).json())
    .toEqual({ ok: false, code: 'starter_subscription_not_found' });
  expect(await (await post('storefront.catalogue', {})).json()).toEqual({ ok: false, code: 'host_binding_required' });
  await request.get(origin + '/api/fixtures/state/account.delivery_late', { maxRedirects: 0 });
  expect(await (await post('account.deliveryAlignmentConfirm', {
    subscriptionRef: randomUUID(), shipmentRef: randomUUID(), deliveredConfirmed: true,
  })).json()).toEqual({ ok: false, code: 'delivery_alignment_replacement_not_delivered' });
});

test('fixture HTTP intake retains unavailable bindings and operator admission', async ({ request }) => {
  const post = async (operation: string, data: Record<string, unknown> = {}) => {
    const response = await request.post(origin + '/api/actions/' + operation, {
      headers: { origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() }, data,
    });
    return response.json();
  };
  expect((await request.get(origin + '/api/fixtures/state/browse.default', { maxRedirects: 0 })).status()).toBe(303);
  const status = await post('application.status');
  expect(status.value.bindings.map((item: { operation: string }) => item.operation)).toEqual(operations);
  expect(await post('operator.returnDecideStock')).toEqual({ ok: false, code: 'operator_required' });
  for (const [operation, input] of [['partners.submit', {
    company: 'Fictional Studio', country: 'ZZ', firstName: 'Alex', lastName: 'Example', email: 'partner@example.test',
  }], ['acquisition.submit', { email: 'tester@example.test', consent: true,
    addressChoiceId: 'demo-location', locale: config.market.defaultLocale }],
  ['review.read', { grant: `review-grant:${randomUUID()}` }], ['unsubscribe.apply', { token: null }]] as const) {
    expect(status.value.bindings).toContainEqual({ operation, declared: true, bound: false, checked: false });
    expect(await post(operation, input)).toEqual({ ok: false, code: 'host_binding_required' });
  }
  expect(await post('operator.partners', { operatorRef: randomUUID() })).toEqual({ ok: false, code: 'operator_required' });
  expect(await post('tracking.read', { shipmentRef: randomUUID() })).toEqual({ ok: false, code: 'starter_tracking_access_unavailable' });
});

// The next two groups open the store of this application, whatever it sells.
for (const mode of ['one_time', 'subscription'] as const) {
  test(`fixture HTTP quote contract ${mode}`, async ({ request }) => {
    const { base } = storeHost;
    expect((await request.get(base + '/api/fixtures/state/browse.default', { maxRedirects: 0 })).status()).toBe(303);
    const validate = (cart: unknown) => request.post(base + '/api/actions/offer.validate', {
      headers: { origin: base, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
      data: { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY },
    });
    if (!sells(mode)) {
      const cart = unsoldModeCart(store, mode);
      expect(await (await validate(cart)).json()).toMatchObject({ ok: false, code: 'purchase_mode_unavailable',
        issues: [{ code: 'product_not_sold', subject: cart.lines[0]!.sku }] });
      return;
    }
    const entry = storeProof.routes?.selectionEntry?.[mode];
    expect(entry, `Set routes.selectionEntry.${mode} in owned/storefront-proof.json`).toBeDefined();
    const selection = parseSelectionEntry(store, new URL(entry!, base).searchParams);
    if (selection.kind !== 'read') throw new Error('invalid proof selection');
    expect(selection.candidate.mode).toBe(mode);
    const response = await validate(selection.candidate);
    expect(response.status()).toBe(200);
    const { ok, value } = await response.json();
    expect(ok).toBe(true);
    const quote = commerceQuoteV2Schema.parse(value.quote);
    expect(value.quoteAcceptance).toBeNull();
    expect(value.lines.map(({ sku, quantity }: { sku: string; quantity: number }) => ({ sku, quantity })))
      .toEqual(selection.candidate.lines);
    expect(value.expectedTotal).toEqual({ amountMinor: quote.payableMinor, currency: quote.currency });
  });
}

/** The states that show a subscription cart. A store without subscriptions refuses them by name. */
const subscriptionStates = ['cart.disclosures_and_consent', 'cart.sign_in_before_recurring_assent', 'cart.mode_switch_conflict'];
for (const state of storefrontFixtureStates) {
  test(`fixture address opens ${state.id}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const response = await page.goto(storeHost.base + states.find(value => value.id === state.id)!.address);
    const refusal = state.id === 'checkout.tax_added' && store.purchase.taxBasis !== 'tax_exclusive' ? 'starter_fixture_tax_adapter_required'
      : subscriptionStates.includes(state.id) && !sells('subscription') ? 'starter_fixture_selection_entry_required' : null;
    if (refusal) {
      expect(response?.status()).toBe(409);
      expect(await response?.json()).toMatchObject({ ok: false, code: refusal, observed: expect.any(String),
        cause: expect.any(String), fix: expect.any(String), recheck: expect.any(String) });
      return;
    }
    expect(response?.status()).toBe(200);
    expect(response?.headers()['x-openlup-data-mode']).toBe('fixture');
    await expect(page.locator('[data-openlup-fixture-banner]')).toBeVisible();
    await expect(page.locator('main h1')).toBeVisible();
    if (state.anchor) await expect(page.locator(`[data-openlup-state="${state.anchor}"]`)).toBeVisible();
    if (state.id !== 'browse.default') {
      for (const action of state.obligations.flatMap(obligation => obligation.offers)) {
        await expect(page.locator(`[data-openlup-action="${action}"]`)).toBeVisible();
      }
    }
    if (state.id === 'checkout.recovery_link_expired') await expect(page.getByText('starter_recovery_expired', { exact: true })).toBeVisible();
    if (state.id === 'checkout.consent_required') await expect(page.locator('[data-openlup-field="terms_accepted"]')).not.toBeChecked();
    if (state.id === 'account.signed_in' && !sells('subscription')) {
      // The account opens without a subscription, and its read says why.
      await expect(page.getByText('33333333-3333-4333-8333-333333333333').first()).toBeVisible();
      await expect(page.locator('[data-care-state], [data-editor-subscription]')).toHaveCount(0);
      const { base } = storeHost;
      const read = await page.request.post(base + '/api/actions/account.read', { headers: { origin: base, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() }, data: {} });
      expect(await read.json()).toMatchObject({ ok: false, code: 'starter_fixture_subscription_product_required', fix: expect.any(String) });
    } else if (state.id === 'account.signed_in') {
      const product = store.offer.products.find(item => item.permittedPurchaseModes.includes('subscription'))!;
      await expect(page.locator('[data-care-state="active"]')).toHaveCount(1);
      await expect(page.getByTestId('subscription-editor-entries')).toContainText(product.name[store.market.defaultLocale]);
      const { amountMinor, currency } = product.unitPrice;
      const price = new Intl.NumberFormat(store.market.defaultLocale, { style: 'currency', currency }).format(amountMinor / 100);
      const recurring = page.getByTestId('subscription-editor-entries').locator('[data-editor-subscription] > p').nth(1);
      await expect(recurring, 'account.signed_in recurring_price_missing').toBeVisible();
      await expect(recurring, 'account.signed_in stale_recurring_price').toHaveText(price);
    }
  });
}

for (const status of ['paused', 'cancelled'] as const) {
  test(`fixture current package shows no renewal date or amount when ${status}`, async ({ page }) => {
    await page.route('**/api/actions/account.read', async route => {
      const response = await route.fetch();
      const json = await response.json();
      for (const subscription of json.value.subscriptionEditors) Object.assign(subscription, { status, canEditUpcomingPackage: false });
      await route.fulfill({ response, json });
    });
    await page.goto(origin + states.find(value => value.id === 'account.signed_in')!.address);
    const entry = page.getByTestId('subscription-editor-entries').locator('[data-editor-subscription]');
    await expect(entry.locator('li')).not.toHaveCount(0);
    // The heading, the package lines and why it cannot be edited; no paragraph promises a renewal or names its price.
    await expect(entry.locator(':scope > p')).toHaveCount(1);
    await expect(entry.locator(':scope > p')).toHaveAttribute('role', 'alert');
  });
}

for (const policy of ['refuse_changed', 'update_in_place'] as const) {
  test(`fixture checkout checks fresh totals and preserves ${policy} replay`, async ({ request }) => {
    const proof = { ...demoStorefrontProof, changedPayloadPolicy: policy };
    const { base, close } = await openStore(config, proof);
    const headers = { origin: base, 'x-starter-request': '1' };
    const email = 'buyer@example.test';
    const empty = { orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 };
    const observe = async () => (await (await request.get(`${base}/api/fixtures/observer?subject=${email}`)).json()).value;
    try {
      for (const [mode, scenario] of [['one_time', 'lost_response_edited_payload'], ['subscription', 'paid_pending_activation']] as const) {
        const selection = parseSelectionEntry(config, new URL(proof.routes!.selectionEntry![mode]!, base).searchParams);
        if (selection.kind !== 'read') throw new Error(`Fixture selection is invalid for ${mode}.`);
        const input = { cart: selection.candidate, email, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, termsAccepted: true, termsRevision: config.legal.revision };
        const quote = async () => {
          const answer = await request.post(`${base}/api/actions/offer.validate`, { data: input, headers: { ...headers, 'idempotency-key': randomUUID() } });
          expect(answer.status()).toBe(200);
          return (await answer.json()).value.expectedTotal as { amountMinor: number; currency: string };
        };
        const open = async (path: string) => expect((await request.get(base + path, { maxRedirects: 0 })).status()).toBe(303);
        const submit = (key: string, expectedTotal: unknown) => request.post(`${base}/api/actions/checkout.create`, {
          data: { ...input, expectedTotal }, headers: { ...headers, 'idempotency-key': key },
        });
        await open(`/api/fixtures/scenario/${scenario}`);
        const total = await quote();
        const wrongAmount = { ...total, amountMinor: total.amountMinor - 1 };
        for (const [label, invalid, code] of [
          ['missing', undefined, 'starter_expected_total_required'],
          ['malformed', { ...total, amountMinor: String(total.amountMinor) }, 'starter_expected_total_required'],
          ['amount', wrongAmount, 'starter_quote_price_changed'],
          ['currency', { ...total, currency: total.currency === 'USD' ? 'EUR' : 'USD' }, 'starter_quote_price_changed'],
        ] as const) {
          await open(`/api/fixtures/scenario/${scenario}`);
          const key = randomUUID();
          const response = await submit(key, invalid);
          expect.soft(response.status(), `${mode} / ${label}`).toBe(409);
          expect.soft(await response.json()).toMatchObject({ ok: false, code, observed: expect.any(String),
            cause: expect.any(String), fix: expect.any(String), recheck: expect.any(String) });
          expect.soft(await observe()).toEqual(empty);
          if (response.status() !== 409) continue;
          const accepted = await submit(key, total);
          expect(accepted.status()).toBe(200);
          const { value: { orderRef } } = await accepted.json();
          expect(await (await submit(key, total)).json()).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
          const changed = await submit(key, wrongAmount);
          if (policy === 'refuse_changed') {
            expect(changed.status()).toBe(409);
            expect(await changed.json()).toEqual({ ok: false, code: 'starter_checkout_changed' });
          } else {
            expect(changed.status()).toBe(200);
            expect(await changed.json()).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
          }
          const retained = policy === 'refuse_changed' ? total : wrongAmount;
          expect(await (await submit(key, retained)).json()).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
          expect(await observe()).toEqual({ ...empty, orders: 1, payableOrders: 1, holds: 1 });
        }

        await open('/api/fixtures/state/checkout.price_changed');
        const key = randomUUID();
        const initial = await quote();
        expect((await submit(key, undefined)).status()).toBe(409);
        const afterInvalid = await quote();
        expect.soft(afterInvalid, 'invalid assent leaves the scripted quote unchanged').toEqual(initial);
        if (afterInvalid.amountMinor !== initial.amountMinor) continue;
        const changed = await submit(key, initial);
        expect(changed.status()).toBe(409);
        expect(await changed.json()).toMatchObject({ ok: false, code: 'starter_quote_price_changed' });
        const refreshed = await quote();
        expect(refreshed).toEqual({ ...initial, amountMinor: initial.amountMinor + 1 });
        expect(await observe()).toEqual(empty);
        const accepted = await submit(key, refreshed);
        expect(accepted.status()).toBe(200);
        const { value: { orderRef } } = await accepted.json();
        expect(await (await submit(key, refreshed)).json()).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
        expect(await observe()).toEqual({ ...empty, orders: 1, payableOrders: 1, holds: 1 });
      }
    } finally { await close(); }
  });
}

test('the state sheet captures staged card retry and resumed handoff', async ({ browser }, info) => {
  const ids = ['checkout.declined_retry_same_attempt', 'checkout.handoff_resumed'];
  const configured = demoProof;
  const identity = await storefrontBuildIdentity(process.cwd(), configured, undefined, 'fixture_preview');
  await writeStatesSheet(info.outputDir, identity, (state, width, scenario) =>
    ids.includes(state.id) ? captureState(browser, origin, configured, identity, state, width, scenario)
      : Promise.resolve({ screenshot: null, anchors: [] }));
  const directory = info.outputPath('.context/storefront-states');
  const index = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8'));
  const html = await readFile(join(directory, 'index.html'), 'utf8');
  for (const id of ids) {
    const state = index.states.find((item: { id: string }) => item.id === id);
    for (const [position, width] of [320, 1280].entries()) {
      const screenshot = `${id}.${width}.png`;
      expect.soft(state.captures[position]).toEqual({ width, screenshot, warnings: [] });
      expect.soft(html.includes(`href="${screenshot}"`), screenshot).toBe(true);
      if (state.captures[position].screenshot) {
        const png = await readFile(join(directory, screenshot));
        expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        expect(png.readUInt32BE(16)).toBe(width);
      }
    }
  }
});

test('fixture price change requires a second review before creating an order', async ({ page }) => {
  const quote = () => page.waitForResponse(response => response.url().endsWith('/api/actions/offer.validate') && response.ok());
  const initial = quote();
  await page.goto(`${origin}/api/fixtures/state/checkout.price_changed`);
  const terms = page.locator('[data-openlup-field="terms_accepted"]');
  const submit = page.locator('[data-openlup-action="place_order"]');
  await expect(terms).toBeVisible();
  const before = (await (await initial).json()).value.totalMinor;
  await expect(page.locator('.summary')).toBeVisible();
  await terms.check();
  const refused = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
  const refreshed = quote();
  await submit.click();
  expect(await (await refused).json()).toMatchObject({ ok: false, code: 'starter_quote_price_changed' });
  expect((await (await refreshed).json()).value.totalMinor).toBe(before + 1);
  await expect(page.locator('.summary')).toBeVisible();
  await expect(terms).not.toBeChecked();
  await terms.check();
  const accepted = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
  await submit.click();
  expect(await (await accepted).json()).toMatchObject({ ok: true });
});

for (const version of [1, 2] as const) test(`an edited version ${version} cart withdraws its quote until the new selection has one`, async ({ page }) => {
  const store = structuredClone(selectDemoConfiguration());
  if (version === 2) store.offer.purchaseSelectionVersion = 2;
  const { base, close } = await openStore(store);
  try {
    const { sku } = store.offer.products[0]!;
    const quantity = page.locator('.cart-lines input[type="number"]');
    const proceed = page.locator('[data-openlup-action="proceed_to_checkout"]');
    const total = page.locator('.cart-lines ~ [aria-live] .summary');
    const quoted: { lines: { quantity: number }[]; mode?: string; cadenceDays?: number }[] = [];
    // The answer for four units arrives only after the buyer has asked for five.
    let release = () => {};
    const five = new Promise<void>(resolve => { release = resolve; });
    let held: Promise<void> | undefined;
    await page.route('**/api/actions/offer.validate', async route => {
      const { cart } = route.request().postDataJSON();
      quoted.push(cart);
      const response = await route.fetch();
      if (cart.lines[0].quantity === 4) await five;
      await held;
      await route.fulfill({ response }).catch(() => {});
      if (cart.lines[0].quantity === 5) release();
    });
    const saved = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.includes(':cart:')).map(([, value]) => JSON.parse(value))[0]);
    await page.goto(`${base}/api/fixtures/state/browse.default`);
    await page.goto(`${base}/cart?mode=one_time&line=${sku}%3A1`);
    await expect(proceed).toBeVisible();
    const first = await total.innerText();

    // The edit is not finished: no quote, no way to checkout, and the saved cart is untouched.
    await quantity.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('2');
    await expect(proceed).toHaveCount(0);
    await expect(total).toHaveCount(0);
    expect((await saved()).lines[0].quantity).toBe(1);
    // The buyer types the quoted selection again and gets its quote back.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('1');
    await expect(total).toHaveText(first, { useInnerText: true });

    for (const units of ['4', '5']) {
      await quantity.focus();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type(units);
      await page.keyboard.press('Tab');
    }
    await five;
    await expect(proceed).toBeVisible();
    const second = await total.innerText();
    expect(second).not.toBe(first);
    expect(quoted.at(-1)!.lines[0]!.quantity).toBe(5);
    // The late answer changes nothing.
    await page.waitForTimeout(300);
    expect(await total.innerText()).toBe(second);

    // A version 2 cart keeps the mode in its line and the interval in its plan.
    for (const [field, value, expected] of [
      version === 1 ? ['select[name="mode"]', 'subscription', { mode: 'subscription' }] as const
        : ['select[data-line-mode]', 'subscription', { lines: [{ mode: 'subscription' }] }] as const,
      ['select[name="cadenceDays"]', '56', version === 1 ? { mode: 'subscription', cadenceDays: 56 }
        : { lines: [{ mode: 'subscription' }], subscription: { cadenceDays: 56 } }] as const,
    ]) {
      const before = quoted.length;
      let answer = () => {};
      held = new Promise<void>(resolve => { answer = resolve; });
      await page.locator(field).selectOption(value);
      // The old price and the way to checkout are gone while the new selection has no answer.
      await expect(proceed, `${field} withdraws the offer`).toHaveCount(0);
      await expect(total).toHaveCount(0);
      await expect.poll(() => quoted.slice(before)).toMatchObject([expected]);
      answer();
      await expect(proceed).toBeVisible();
      await expect(total).toBeVisible();
    }
    // Checkout by keyboard takes the selection that the page quoted, and back shows it again.
    await proceed.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/checkout/u);
    expect((await saved()).lines[0].quantity).toBe(5);
    await page.goBack();
    await expect(quantity).toHaveValue('5');
    await expect(proceed).toBeVisible();
  } finally { await close(); }
});

// The managed pages always show sandbox controls, but the host's answer decides the rail: an order the host does not
// admit to the sandbox rail continues at the provider's address, with no sandbox payment.
test('a resumed provider action on a provider-only host links its address and sends no sandbox payment', async ({ page }) => {
  await page.route('**/api/actions/checkout.read', async route => {
    const response = await route.fetch();
    const answer = await response.json();
    if (answer.ok) delete answer.value.sandboxPayment;
    await route.fulfill({ response, json: answer });
  });
  const tokenPays: unknown[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/actions/checkout.tokenPay')) tokenPays.push(request.postDataJSON()); });
  const inspection = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.payment'));
  await page.goto(`${origin}/api/fixtures/state/checkout.handoff_resumed`);
  const answer = await (await inspection).json();
  expect(answer).toMatchObject({ ok: true, value: { orderRef: expect.any(String), attemptRef: expect.any(String),
    action: { kind: 'redirect', url: expect.stringMatching(/^https:\/\//u) } } });
  const destination: string = answer.value.action.url;
  const { action, attribute } = storefrontAnchor;
  const continuation = page.locator(`[${attribute.action}="${action.continue_payment}"]`);
  await expect(continuation).toHaveCount(1);
  await expect(continuation).toHaveAttribute('href', destination);
  await page.route(destination, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Provider</title>' }));
  await continuation.click();
  await expect(page).toHaveURL(destination);
  expect(tokenPays).toEqual([]);
});

test('a failed element load remounts without sending a payment command', async ({ page }) => {
  const { action, attribute, state } = storefrontAnchor;
  await page.goto(`${origin}/api/fixtures/state/checkout.payment_form_failed`);
  const remount = page.locator(`[${attribute.action}="${action.reload_payment_form}"]`);
  await expect(remount).toBeVisible();
  const amount = page.locator('[data-card-payment-total]');
  await expect(amount).toContainText(config.market.currency);
  const frozen = await amount.innerText();
  const paymentCommands: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/actions/checkout.')) paymentCommands.push(request.url());
  });
  await remount.click();
  await expect(page.locator(`[${attribute.state}="${state.payment_form_ready}"]`)).toBeVisible();
  await expect(amount).toHaveText(frozen);
  expect(paymentCommands).toEqual([]);
});

test('a declined card retry returns an element for the same attempt', async ({ page }) => {
  const { action, attribute, state } = storefrontAnchor;
  await page.goto(`${origin}/api/fixtures/state/checkout.declined_retry_same_attempt`);
  const observed = async () => (await (await page.request.get(`${origin}/api/fixtures/observer?subject=address`)).json()).value;
  const before = await observed();
  await page.locator(`[${attribute.action}="${action.retry_payment}"]`).click();
  await expect(page.locator(`[${attribute.state}="${state.payment_form_ready}"]`)).toBeVisible();
  expect(await observed()).toEqual(before);
});

test('the card binding retains card-only options and waits for authority', async ({ page }) => {
  const { action, attribute, state } = storefrontAnchor;
  await bindOfflineCardElement(page);
  await page.route('**/api/payment-element.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export { paymentElement } from ${JSON.stringify(offlineCardModule)};`,
  }));
  await page.goto(`${origin}/api/fixtures/state/checkout.payment_form_ready`);
  const card = page.locator('[data-stub-card-element="mounted"]');
  await expect(card).toBeVisible();
  expect(JSON.parse((await card.getAttribute('data-card-options'))!)).toEqual({
    paymentMethodOrder: ['card'], wallets: { applePay: 'never', googlePay: 'never' },
  });
  await page.locator(`[${attribute.action}="${action.submit_payment}"]`).click();
  await expect(page.locator(`[${attribute.state}="${state.awaiting_authority}"]`)).toBeVisible();
  await expect(page.locator(`[${attribute.state}="${state.paid}"]`)).toHaveCount(0);
});

test('the fixture element reload and return scenario passes at 320 pixels', async ({ page }) => {
  const scenario = storefrontScenarios.find(item => item.id === 'client_action_pending_reload_return')!;
  test.setTimeout(storefrontTestTimeoutMs(scenario));
  page.setDefaultNavigationTimeout(5_000);
  const address = `/api/fixtures/scenario/${scenario.id}`;
  const configured = demoProof;
  const identity = await storefrontBuildIdentity(process.cwd(), configured, undefined, 'fixture_preview');
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto(origin + address);
  const handle = createPageHandle(page, { origin });
  const result = await runStorefrontScenario({
    scenario, tier: 'fixture_preview', profile: config.id, width: 320,
    page: {
      ...handle,
      async fill(target, value, options) {
        // The network can settle before the checkout renders the quote and resets consent.
        if ('attribute' in target && target.attribute === 'field' && target.value === storefrontAnchor.field.terms_accepted) {
          await expect(page.locator('.summary')).toBeVisible({ timeout: options.timeoutMs });
        }
        return handle.fill(target, value, options);
      },
      async clearClientState() {
        await page.context().clearCookies();
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
      },
    },
    proofFile: configured.proofFile, adapter: { routes: { selectionEntry: { one_time: address } } },
    commands: starterStorefrontCommands, keyHeader: starterStorefrontKeyHeader, ...identity, runId: randomUUID(), clock: { now: Date.now }, quietMs: 100, timeoutMs: 5_000,
    observer: {
      kind: 'fixture',
      async ledger(subject) {
        const answer = await page.request.get(`${origin}/api/fixtures/observer`, { params: { subject } });
        expect(answer.ok()).toBe(true);
        return (await answer.json()).value;
      },
    },
    outcomes: {
      capabilities: ['settled_after_element_return'],
      async produce() {
        const credential = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), purchaseRecordKey(config.id));
        const response = await page.request.post(`${origin}/api/actions/checkout.paymentSimulate`, {
          headers: { Origin: origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
          data: { ...credential, outcome: 'captured' },
        });
        expect(response.ok()).toBe(true);
      },
    },
  });
  expect(result.kind).toBe('verdict');
  if (result.kind === 'verdict') {
    expect(result.verdict.findings).toEqual([]);
    expect(result.verdict.result).toBe('passed');
    expect(result.verdict.control.applied).toBe(true);
  }
});

test.describe(() => {
  let owned: typeof config;
  let exclusiveHost: Host | undefined;
  let base: string;
  const empty = { orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 };
  const actionPath = (operation: string) => `/api/actions/${operation}`;
  const quotePath = actionPath('offer.validate');
  const createPath = actionPath('checkout.create');
  const action = (page: Page, name: string) => page.locator(`[data-openlup-action="${name}"]`);
  const terms = (page: Page) => page.locator('[data-openlup-field="terms_accepted"]');
  const stateAddress = (state: string) => `${base}/api/fixtures/state/${state}`;
  const money = (minor: number) => new Intl.NumberFormat(owned.market.defaultLocale, {
    style: 'currency', currency: owned.market.currency,
  }).format(minor / 100);
  const post = (page: Page, operation: string, data: unknown, key: string = randomUUID()) =>
    page.request.post(base + actionPath(operation), {
      headers: { Origin: base, 'X-Starter-Request': '1', 'Idempotency-Key': key },
      data: data as Record<string, unknown>,
    });
  const reply = (page: Page, path: string) => page.waitForResponse(response => response.url().endsWith(path), { timeout: 10_000 });
  const observe = async (page: Page, subject: string) => {
    const response = await page.request.get(base + '/api/fixtures/observer', { params: { subject } });
    expect(response.ok()).toBe(true);
    return (await response.json()).value;
  };

  test.beforeEach(async () => {
    owned = structuredClone(config);
    owned.purchase.taxBasis = 'tax_exclusive';
    owned.quote.acquisition.enabled = false;
    owned.offer.products[0]!.unitPrice.amountMinor = 4000;
    owned.offer.shippingMinor = 6;
    owned.offer.freeShippingFromMinor = 20_000;
    exclusiveHost = await openStore(owned);
    base = exclusiveHost.base;
  });

  test.afterEach(async () => { await exclusiveHost?.close(); });

  async function expectQuote(page: Page, value: { taxMinor: number; totalMinor: number }, showsTax = true,
    totalLabel = /^(Estimated total|Szacowana suma)$/u) {
    const summary = page.locator('.summary');
    const tax = summary.locator('[data-quote-tax]');
    if (showsTax) {
      await expect(tax.locator('dt')).toHaveText(/^(Sales tax|Podatek)$/u);
      await expect(tax.locator('dd')).toHaveText(money(value.taxMinor));
      await expect(tax).toBeVisible();
    } else await expect(tax).toHaveCount(0);
    const total = summary.locator('dl > div').filter({ has: page.locator('dt').filter({ hasText: totalLabel }) });
    await expect(total.locator('dd')).toHaveText(money(value.totalMinor));
    await expect(total).toBeVisible();
  }

  test('exclusive fixture quotes render tax and payable', async ({ browser }) => {
    const proof = demoStorefrontProof;
    const [first, , small] = owned.offer.products;
    for (const width of [320, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      try {
        const replaceAmounts = async (route: Route) => {
          const response = await route.fetch();
          const answer = await response.json();
          if (answer.ok) {
            const value = answer.value;
            value.taxMinor += 211;
            value.totalMinor += 211;
            value.expectedTotal.amountMinor += 211;
            value.quote.payableMinor += 211;
          }
          await route.fulfill({ response, json: answer });
        };
        await page.route('**' + quotePath, replaceAmounts);
        await page.goto(stateAddress('browse.default'));
        await page.goto(base + '/build-your-box');
        let response = reply(page, quotePath);
        await page.locator(`input[name="${first!.sku}"]`).fill('1');
        await expectQuote(page, (await (await response).json()).value);
        await page.goto(base + `/products/${first!.slug}`);
        await page.getByRole('button', { name: 'Add to cart' }).click();
        response = reply(page, quotePath);
        await page.locator('main').getByRole('link', { name: 'Cart', exact: true }).click();
        await expect(page).toHaveURL(base + '/cart');
        await expectQuote(page, (await (await response).json()).value);

        await page.evaluate(() => localStorage.clear());
        for (const id of ['cart.with_selection', 'checkout.consent_required', 'checkout.tax_added', 'checkout.price_changed']) {
          response = reply(page, quotePath);
          await page.goto(stateAddress(id));
          await expectQuote(page, (await (await response).json()).value);
        }
        // The same reply without the host marker follows the installed builder and cart presentation.
        const unmark = async (route: Route) => {
          const response = await route.fetch();
          const body = (await response.text()).replace(/<aside[^>]*data-openlup-fixture-banner[^>]*>.*?<\/aside>/su, '');
          await route.fulfill({ response, body });
        };
        await page.route('**/build-your-box', unmark);
        response = reply(page, quotePath);
        await page.goto(base + '/build-your-box');
        await expect(page.locator('[data-openlup-fixture-banner]')).toHaveCount(0);
        await expectQuote(page, (await (await response).json()).value, false);
        await page.route('**/cart?*', unmark);
        response = reply(page, quotePath);
        await page.goto(base + proof.routes!.selectionEntry!.one_time);
        await expect(page.locator('[data-openlup-fixture-banner]')).toHaveCount(0);
        await expectQuote(page, (await (await response).json()).value, false);
        await page.unroute('**/cart?*');
        await page.unroute('**/build-your-box');
        await page.unroute('**' + quotePath, replaceAmounts);

        response = reply(page, quotePath);
        await page.goto(stateAddress('checkout.price_changed'));
        const initial = (await (await response).json()).value;
        await expectQuote(page, initial);
        expect(initial.shippingMinor).toBe(6);
        const subject = await page.locator('[name="email"]').inputValue();
        const cart = parseSelectionEntry(owned, new URL(proof.routes!.selectionEntry!.one_time!, base).searchParams);
        expect(cart.kind).toBe('read');
        if (cart.kind !== 'read') throw new Error('invalid proof selection');
        const submit = { cart: cart.candidate, email: subject, termsAccepted: true, termsRevision: owned.legal.revision };
        const taxExcluded = { ...submit, expectedTotal: { ...initial.expectedTotal, amountMinor: initial.totalMinor - initial.taxMinor } };
        expect(await (await post(page, 'checkout.create', taxExcluded)).json()).toMatchObject({ ok: false, code: 'starter_quote_price_changed' });
        await terms(page).check();
        const changed = reply(page, createPath);
        await action(page, 'place_order').click();
        expect(await (await changed).json()).toMatchObject({ ok: false, code: 'starter_quote_price_changed' });
        const refreshed = { taxMinor: initial.taxMinor + 1, totalMinor: initial.totalMinor + 2 };
        await expectQuote(page, refreshed);
        await expect(terms(page)).not.toBeChecked();
        expect(await (await post(page, 'checkout.create', { ...submit, expectedTotal: initial.expectedTotal })).status()).toBe(409);
        expect(await observe(page, subject)).toEqual(empty);
        await terms(page).check();
        const placed = reply(page, createPath);
        await action(page, 'place_order').click();
        const accepted = await placed;
        const placedBody = await accepted.json();
        expect(placedBody.ok).toBe(true);
        const request = accepted.request();
        const replay = await post(page, 'checkout.create', request.postDataJSON(), (await request.allHeaders())['idempotency-key']!);
        expect(await replay.json()).toMatchObject({ ok: true, replayed: true, value: { orderRef: placedBody.value.orderRef } });
        expect(await observe(page, subject)).toEqual({ ...empty, orders: 1, payableOrders: 1, holds: 1 });

        const previousSmall = structuredClone(small!);
        small!.unitPrice.amountMinor = 6;
        small!.permittedPurchaseModes = ['one_time'];
        owned.offer.shippingMinor = 0;
        const freshSession = await page.request.get(stateAddress('browse.default'), { maxRedirects: 0 });
        expect(freshSession.status()).toBe(303);
        await page.evaluate(() => localStorage.clear());
        const zeroCart = base + `/cart?mode=one_time&line=${small!.sku}%3A1`;
        const zeroReply = page.waitForResponse(response => response.url().endsWith(quotePath)
          && response.request().postDataJSON().cart.lines[0]?.sku === small!.sku, { timeout: 10_000 }).then(response => response.json());
        await page.goto(zeroCart);
        const { value: zero } = await zeroReply;
        expect(zero.taxMinor).toBe(0);
        await expectQuote(page, zero);
        Object.assign(small!, previousSmall);
        owned.offer.shippingMinor = 6;
      } finally { await page.close(); }
    }
  });

  test('exclusive one-time review clears assent when tax changes at the same payable', async ({ browser }) => {
    const product = owned.offer.products[0]!;
    for (const width of [320, 1280]) {
      product.unitPrice.amountMinor = 4000;
      owned.offer.shippingMinor = 6;
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      try {
        const replyBefore = reply(page, quotePath);
        await page.goto(stateAddress('checkout.tax_added'));
        const { value: initial } = await (await replyBefore).json();
        await expectQuote(page, initial);
        await terms(page).check();
        product.unitPrice.amountMinor = 3998;
        owned.offer.shippingMinor = 7;
        const creates: Request[] = [];
        page.on('request', request => { if (request.url().endsWith(createPath)) creates.push(request); });
        await action(page, 'place_order').click();
        await expectQuote(page, { taxMinor: initial.taxMinor + 1, totalMinor: initial.totalMinor });
        await expect(terms(page)).not.toBeChecked();
        expect(creates).toHaveLength(0);
        const placed = reply(page, createPath);
        await terms(page).check();
        await action(page, 'place_order').click();
        const response = await placed;
        expect(await response.json()).toMatchObject({ ok: true });
        expect(response.request().postDataJSON().expectedTotal).toEqual(initial.expectedTotal);
        expect(creates).toHaveLength(1);
      } finally { await page.close(); }
    }
  });

  for (const width of [320, 1280]) for (const legacy of [false, true]) {
    const title = `exclusive subscription merchandise-only revalidation clears assent at ${width} pixels`;
    test(legacy ? title + ' (legacy quote)' : title, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      let revised = false;
      const supplied = 37;
      await page.route('**' + quotePath, async route => {
        const response = await route.fetch();
        const answer = await response.json();
        if (revised) expect(answer.ok).toBe(true);
        if (!answer.ok) return route.fulfill({ response });
        const quote = answer.value;
        if (legacy) {
          delete quote.renewalSchedule;
          delete quote.renewalNotice;
          if (revised) quote.productPayableMinor = supplied;
        } else if (revised) {
          // Today's charge stays fixed. The host now supplies the future merchandise price in its renewal schedule.
          quote.renewalSchedule = makeRenewalSchedule({ ...quote, nextProductMinor: supplied,
            regularCadenceDays: quote.cadenceDays, lines: [{ sku: quote.lines[0].sku, quantity: 1, unitMinor: supplied }] });
          quote.renewalNotice = renewalNotice(quote, owned.market.defaultLocale, owned.legal.revision);
        }
        await route.fulfill({ response, json: answer });
      });
      const proof = demoStorefrontProof;
      const query = new URL(proof.routes!.selectionEntry!.subscription!, base).search;
      await page.goto(stateAddress('browse.default'));
      await page.goto(base + '/checkout' + query);
      await page.locator('[name="email"]').fill('subscription@example.test');
      const city = page.locator('[name="city"]');
      await city.fill('Example');
      const reviewed = reply(page, quotePath);
      await city.blur();
      const before = await (await reviewed).json();
      expect(before.ok).toBe(true);
      const acceptedTotal = before.value.expectedTotal;
      await expect(page.locator('[data-checkout-quote-summary] .summary')).toBeVisible();
      const disclosure = page.locator('[data-rosca-disclosure]');
      await expect(disclosure).toBeVisible();
      const original = await disclosure.innerText();
      let creates = 0;
      await page.route('**' + createPath, route => {
        creates++;
        return route.continue();
      });
      revised = true;
      await terms(page).check();
      await action(page, 'place_order').click();
      await expect(disclosure).toContainText(money(supplied));
      expect(await disclosure.innerText()).not.toBe(original);
      await expect(terms(page)).not.toBeChecked();
      expect(creates).toBe(0);
      await terms(page).check();
      const sent = reply(page, createPath);
      await action(page, 'place_order').click();
      const response = await sent;
      expect((await response.json()).ok).toBe(true);
      expect(response.request().postDataJSON()).toMatchObject({
        renderedDisclosure: expect.stringContaining(money(supplied)), expectedTotal: acceptedTotal,
      });
      expect(creates).toBe(1);
    });
  }

  test('exclusive tax-added state sheet captures both widths', async ({ browser }) => {
    const proof = demoProof;
    const identity = await storefrontBuildIdentity(process.cwd(), proof, undefined, 'fixture_preview');
    const variants = [
      { name: 'shipped total reordered', layout: 'reordered', widths: [320, 1280] },
      { name: 'marked renamed total', layout: 'marked', widths: [320, 1280] },
      { name: 'hidden matching subtotal after the total', layout: 'hidden-subtotal', widths: [320, 1280] },
      { name: 'unmarked renamed total', layout: 'renamed', widths: [] },
      { name: 'unmarked renamed total with an automatically marked, CSS-hidden standard total', layout: 'hidden-total', widths: [] },
      { name: 'marked total with an amount hidden at narrow width', layout: 'hidden-amount', widths: [1280] },
      { name: 'marked total with direct digits beside a currency span', layout: 'split-currency', widths: [320, 1280] },
    ] as const;
    type Variant = typeof variants[number];
    const buildFragment = async ({ layout }: Variant) => {
      const result = await build({
        build: { write: false },
        plugins: [{
          name: 'customize-owned-checkout-summary',
          enforce: 'pre',
          transform(source, path) {
            if (!path.endsWith('/owned/fragments.ts')) return;
            const rows = / {8}(row\(context\.t\('shipping'\), quote\.shippingMinor\)),\n {8}(row\(context\.t\('total'\), quote\.totalMinor)(?:, \{ 'data-quote-payable': '' \})?\)\),/u;
            expect(source).toMatch(rows);
            if (layout === 'reordered') return source.replace(rows, '        $2),\n        $1),');
            if (layout === 'marked' || layout === 'hidden-subtotal' || layout === 'hidden-total') {
              const row = /const row = \(label: string, value: number[^\n]*\n/u;
              expect(source).toMatch(row);
              source = source.replace(row, "const row = (label: string, value: number, attributes: Record<string, string> = {}) => el('div', attributes,\n");
            }
            if (layout === 'hidden-subtotal') {
              const subtotal = "row(context.t('subtotal'), quote.subtotalMinor";
              expect(source).toContain(`${subtotal}),\n        `);
              return source.replace(`${subtotal}),\n        `, '')
                .replace(rows, `        $1,\n        $2),\n        ${subtotal}, { hidden: '' })),`);
            }
            const hidden = layout === 'marked' || layout === 'hidden-total'
              ? "        $2, { style: 'display: none' }),\n"
              : '';
            if (layout === 'hidden-amount') return source.replace(rows, `        $1,
        el('div', { 'data-quote-payable': '' },
          el('span', {}, 'Amount due'),
          el('strong', { class: 'payable-amount' }, context.money(quote.totalMinor)),
          el('style', {}, '@media (max-width: 320px) { .payable-amount { display: none; } }'))),`);
            if (layout === 'split-currency') return source.replace(rows, `        $1,
        el('div', {}, el('dt', {}, 'Amount due'), el('dd', {},
          el('strong', { 'data-quote-payable': '' }, el('span', {}, context.money(quote.totalMinor).replace(/[0-9].*/u, '')),
            context.money(quote.totalMinor).replace(/^[^0-9]+/u, ''))))),`);
            const payable = layout === 'marked'
              ? "el('div', {}, el('dt', {}, 'Amount due'), el('dd', { 'data-quote-payable': '' }, context.money(quote.totalMinor)))"
              : "row('Amount due', quote.totalMinor)";
            return source.replace(rows, `        $1,\n${hidden}        ${payable}),`);
          },
        }],
      });
      if (!('output' in result)) throw new Error('Expected one managed client build.');
      const entry = result.output.find(chunk => chunk.type === 'chunk' && chunk.isEntry);
      if (entry?.type !== 'chunk') throw new Error('Expected the managed client entry.');
      return entry.code;
    };
    const directory = await mkdtemp(join(tmpdir(), 'exclusive-state-sheet-'));
    const id = 'checkout.tax_added';
    const captureBrowser = (body: string, variant: Variant, releaseQuote: boolean) => ({
      async newContext(options: Parameters<Browser['newContext']>[0]) {
        const { layout, widths }: { layout: Variant['layout']; widths: readonly number[] } = variant;
        const context = await browser.newContext(options);
        const newPage = context.newPage.bind(context);
        context.newPage = async () => {
          const page = await newPage();
          let value: { taxMinor: number; totalMinor: number } | undefined;
          const screenshot = page.screenshot.bind(page);
          page.screenshot = async options => {
            expect(releaseQuote).toBe(true);
            expect(value).toBeDefined();
            const width = page.viewportSize()!.width;
            const payable = page.locator('.summary [data-quote-payable]');
            if (layout === 'hidden-amount') {
              const amount = payable.locator('strong');
              await expect(payable).toBeVisible();
              await expect(amount).toHaveText(money(value!.totalMinor));
              await expect(amount).toBeVisible({ visible: widths.includes(width) });
              return screenshot(options);
            }
            if (!widths.includes(width)) return screenshot(options);
            const markedAmount = layout === 'marked' || layout === 'split-currency';
            await expectQuote(page, value!, true, markedAmount ? /^Amount due$/u : undefined);
            const amount = markedAmount ? payable : payable.locator('dd');
            await expect(amount).toBeVisible();
            await expect(amount).toHaveText(money(value!.totalMinor));
            await expect(payable).toHaveCSS('font-weight', '700');
            if (!markedAmount) await expect(page.locator('.summary [data-quote-tax] + [data-quote-payable]')).toBeVisible();
            const shippingLabel = ownedLabel('shipping');
            const shipping = page.locator('.summary dl > div').filter({ has: page.locator('dt').filter({ hasText: shippingLabel }) });
            await expect(shipping).toHaveCSS('font-weight', '400');
            const lastRow = page.locator('.summary dl > div:last-child');
            if (layout === 'hidden-subtotal') {
              await expect(lastRow).toBeHidden();
              await expect(lastRow.locator('dt')).toHaveText(ownedLabel('subtotal'));
              await expect(lastRow.locator('dd')).toHaveText(money(value!.totalMinor));
            } else if (layout === 'reordered') {
              await expect(lastRow.locator('dt')).toHaveText(shippingLabel);
            }
            return screenshot(options);
          };
          await page.route(/\/assets\/index-[^/]+\.js$/u, async route => {
            await route.fulfill({ contentType: 'text/javascript', body });
          });
          await page.route('**' + quotePath, async route => {
            const response = await route.fetch();
            value = (await response.json()).value;
            if (layout === 'hidden-subtotal' || layout === 'hidden-total' || layout === 'hidden-amount' || layout === 'split-currency') {
              expect(value).toMatchObject({ subtotalMinor: 6, shippingMinor: 0, taxMinor: 0, totalMinor: 6 });
            }
            await expect(page.locator('main h1')).toBeVisible();
            await expect(action(page, 'place_order')).toBeVisible();
            await expect(page.locator('[data-quote-tax]')).toHaveCount(0);
            if (releaseQuote) await route.fulfill({ response });
          });
          return page;
        };
        return context;
      },
    }) as Browser;
    const write = (target: string, capture: Browser) => writeStatesSheet(target, identity, (state, width) =>
      state.id === id ? captureState(capture, base, proof, identity, state, width)
        : Promise.resolve({ screenshot: null, anchors: [] }));
    const read = async (target: string) => {
      const output = join(target, '.context/storefront-states');
      const index = JSON.parse(await readFile(join(output, 'index.json'), 'utf8'));
      return { output, captures: index.states.find((item: { id: string }) => item.id === id).captures };
    };
    const checkCaptures = async (target: string, variant: Variant) => {
      const { output, captures } = await read(target);
      const html = await readFile(join(output, 'index.html'), 'utf8');
      const widths = [320, 1280];
      const captureWidths: readonly number[] = variant.widths;
      const hiddenPayable = variant.layout === 'hidden-amount' || variant.layout === 'hidden-total';
      expect.soft(captures, variant.name).toEqual(widths.map(width => captureWidths.includes(width)
        ? { width, screenshot: `${id}.${width}.png`, warnings: [] }
        : { width, screenshot: null, warnings: [hiddenPayable
          ? `The marked payable amount is not visible at ${width} pixels. Show the quoted total inside the data-quote-payable element at this width.`
          : expect.stringMatching(/put data-quote-payable on the row that renders the quoted total/u)] }));
      for (const [index, width] of widths.entries()) {
        const screenshot = `${id}.${width}.png`;
        if (captures[index]?.screenshot !== screenshot) continue;
        expect(html).toContain(`href="${screenshot}"`);
        const png = await readFile(join(output, screenshot));
        expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        expect(png.readUInt32BE(16)).toBe(width);
      }
    };
    try {
      const [variant] = variants;
      await write(join(directory, 'withheld'), captureBrowser(await buildFragment(variant), variant, false));
      expect((await read(join(directory, 'withheld'))).captures).toEqual([320, 1280].map(width => ({
        width, screenshot: null, warnings: expect.arrayContaining([expect.stringMatching(/amounts did not become visible/u)]),
      })));
      for (const variant of variants) await test.step(variant.name, async () => {
        if (variant.layout === 'hidden-subtotal') {
          owned.offer.products[0]!.unitPrice.amountMinor = 6;
          owned.offer.freeShippingFromMinor = 6;
          // Keep the six-unit price valid for subscription as well as one-time purchases.
          owned.offer.subscriptionRoundingQuantumMinor = 1;
        }
        const target = join(directory, variant.name);
        await write(target, captureBrowser(await buildFragment(variant), variant, true));
        await checkCaptures(target, variant);
      });
    } finally { await rm(directory, { recursive: true }); }
  });

  test('exclusive embedded orders retain frozen tax and payable', async ({ page }) => {
    const proof = demoStorefrontProof;
    const selection = parseSelectionEntry(owned, new URL(proof.routes!.selectionEntry!.one_time!, base).searchParams);
    if (selection.kind !== 'read') throw new Error('invalid proof selection');
    const cart = selection.candidate;
    const product = owned.offer.products.find(item => item.sku === cart.lines[0]!.sku)!;
    const cardMoney = (amount: { amountMinor: number; currency: string }) =>
      new Intl.NumberFormat(owned.market.defaultLocale, { style: 'currency', currency: amount.currency,
        currencyDisplay: 'code', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount.amountMinor / 100);
    type Pair = { total: { amountMinor: number; currency: string }; tax: { amountMinor: number; currency: string } };
    const pair = ({ total, tax }: Pair) => ({ total, tax });
    const checkCard = async (value: Pair, showsTax = true) => {
      const card = page.locator('[data-card-payment-element]');
      await expect(card.locator('[data-card-payment-total]')).toContainText(cardMoney(value.total));
      if (showsTax) await expect(card.locator('[data-order-tax]')).toHaveText('Sales tax ' + cardMoney(value.tax));
      else await expect(card.locator('[data-order-tax]')).toHaveCount(0);
    };
    const openStaged = async (id: string, beforeNavigation?: () => void) => {
      const redirect = await page.request.get(stateAddress(id), { maxRedirects: 0 });
      expect(redirect.status()).toBe(303);
      const target = new URL(redirect.headers().location!);
      const token = target.searchParams.get('token');
      expect(token).toBeTruthy();
      beforeNavigation?.();
      await page.goto(target.href);
      return token!;
    };
    const read = async (token: string) => {
      const response = await post(page, 'checkout.read', { token });
      const result = await response.json();
      expect(result.ok).toBe(true);
      return result.value;
    };
    const reprice = async (frozen: Pair) => {
      product.unitPrice.amountMinor += 2000;
      const revised = await (await post(page, 'offer.validate', { cart })).json();
      expect(revised.ok).toBe(true);
      expect(revised.value.taxMinor).not.toBe(frozen.tax.amountMinor);
      expect(revised.value.totalMinor).not.toBe(frozen.total.amountMinor);
      return revised.value;
    };
    const differs = (variant: 'historical' | 'wrong_currency' | 'missing_total') => async (route: Route) => {
      const response = await route.fetch();
      const result = await response.json();
      if (result.ok) {
        if (variant === 'historical') delete result.value.tax;
        if (variant === 'wrong_currency') result.value.tax.currency = 'USD';
        if (variant === 'missing_total') delete result.value.total;
      }
      await route.fulfill({ response, json: result });
    };

    for (const id of ['unavailable', 'loading', 'ready', 'failed']) {
      const token = await openStaged('checkout.payment_form_' + id);
      const retained = await read(token);
      const frozen = pair(retained);
      expect(frozen.tax).toEqual({ amountMinor: expect.any(Number), currency: frozen.total.currency });
      await checkCard(frozen);
      await reprice(frozen);
      if (id === 'failed') {
        const commands: string[] = [];
        const record = (request: Request) => {
          if (request.method() === 'POST' && request.url().includes('/api/actions/checkout.')) commands.push(request.url());
        };
        page.on('request', record);
        try {
          await action(page, 'reload_payment_form').click();
          await expect(action(page, 'submit_payment')).toBeVisible();
          await checkCard(frozen);
          expect(commands).toEqual([]);
        } finally { page.off('request', record); }
      }
      await page.reload();
      await checkCard(frozen);
      expect(await read(token)).toMatchObject({ ...frozen, orderRef: retained.orderRef, paymentHandoff: retained.paymentHandoff });
      if (id === 'ready') {
        for (const variant of ['historical', 'wrong_currency', 'missing_total'] as const) {
          const intercept = differs(variant);
          await page.route('**' + actionPath('checkout.read'), intercept);
          await page.reload();
          if (variant === 'missing_total') {
            await expect(page.getByText('starter_card_total_unverified', { exact: true })).toBeVisible();
            await expect(page.locator('[data-payment-element-mount], [data-order-tax]')).toHaveCount(0);
          } else await checkCard(frozen, false);
          await page.unroute('**' + actionPath('checkout.read'), intercept);
        }
      }
    }

    const retryToken = await openStaged('checkout.declined_retry_same_attempt');
    const prior = await read(retryToken);
    const attemptBefore = await (await post(page, 'checkout.payment', { action: 'inspect', token: retryToken })).json();
    const retryLedger = await observe(page, 'address');
    const seedQuote = await (await post(page, 'offer.validate', { cart })).json();
    expect(seedQuote.ok).toBe(true);
    const retryAmounts = { total: seedQuote.value.expectedTotal, tax: {
      amountMinor: seedQuote.value.taxMinor, currency: seedQuote.value.currency,
    } };
    await reprice(retryAmounts);
    await action(page, 'retry_payment').click();
    await checkCard(retryAmounts);
    const retried = await read(retryToken);
    expect(retried).toMatchObject({ ...retryAmounts, orderRef: prior.orderRef,
      paymentHandoff: { attemptRef: attemptBefore.value.attemptRef } });
    expect(await observe(page, 'address')).toEqual(retryLedger);

    await page.goto(base + '/api/fixtures/scenario/client_action_pending_reload_return');
    await action(page, 'proceed_to_checkout').click();
    await expectQuote(page, (await (await post(page, 'offer.validate', { cart })).json()).value);
    const subject = await page.locator('[name="email"]').inputValue();
    await terms(page).check();
    const created = reply(page, createPath);
    await action(page, 'place_order').click();
    const create = await created;
    const submitted = create.request().postDataJSON();
    const key = (await create.request().allHeaders())['idempotency-key']!;
    const result = await create.json();
    expect(result.ok).toBe(true);
    const original = result.value;
    const frozen = pair(original);
    const identity = { orderRef: original.orderRef, paymentHandoff: original.paymentHandoff };
    expect(frozen.tax).toEqual({ amountMinor: expect.any(Number), currency: frozen.total.currency });
    await checkCard(frozen);
    const originalLedger = await observe(page, subject);
    expect(originalLedger).toEqual({ ...empty, orders: 1, payableOrders: 1, holds: 1, attempts: 1 });
    await reprice(frozen);
    expect(await (await post(page, 'checkout.create', submitted, key)).json())
      .toMatchObject({ ok: true, replayed: true, value: { ...identity, ...frozen } });
    await page.reload();
    const resumed = reply(page, actionPath('checkout.continuation'));
    await action(page, 'continue_payment').click();
    expect(await (await resumed).json()).toMatchObject({ ok: true, replayed: true, value: { ...identity, ...frozen } });
    await checkCard(frozen);
    expect(await read(original.token)).toMatchObject({ ...identity, ...frozen });

    // A continuation that supplies amounts without a handoff still shows its order summary.
    const withoutHandoff = async (route: Route) => {
      const response = await route.fetch();
      const answer = await response.json();
      expect(answer.ok).toBe(true);
      delete answer.value.paymentHandoff;
      await route.fulfill({ response, json: answer });
    };
    await page.route('**' + actionPath('checkout.continuation'), withoutHandoff);
    await page.reload();
    await action(page, 'continue_payment').click();
    await expect(page.locator('[data-order-total]')).toHaveText(money(frozen.total.amountMinor));
    await expect(page.locator('[data-order-tax]')).toHaveText('Sales tax ' + cardMoney(frozen.tax));
    await page.unroute('**' + actionPath('checkout.continuation'), withoutHandoff);

    const currentShipping = owned.offer.shippingMinor;
    try {
      // The selected unit price is admissible and the combined pre-tax basis fits.
      owned.offer.shippingMinor = Number.MAX_SAFE_INTEGER - cart.lines.reduce((sum, line) =>
        sum + owned.offer.products.find(item => item.sku === line.sku)!.unitPrice.amountMinor * line.quantity, 0);
      const refusal = { ok: false, code: 'starter_quote_unavailable' };
      expect(await (await post(page, 'offer.validate', { cart })).json()).toEqual(refusal);
      expect(await (await post(page, 'checkout.create', submitted)).json()).toEqual(refusal);
      expect(await (await post(page, 'checkout.create', submitted, key)).json())
        .toMatchObject({ ok: true, replayed: true, value: { ...identity, ...frozen } });
      expect(await observe(page, subject)).toEqual(originalLedger);
      await openStaged('checkout.payment_form_ready', () => { owned.offer.shippingMinor = currentShipping; });
      await expect(page.getByText('starter_card_total_unverified', { exact: true })).toBeVisible();
      await expect(page.locator('[data-payment-element-mount], [data-order-tax]')).toHaveCount(0);
    } finally { owned.offer.shippingMinor = currentShipping; }

    const handoffToken = await openStaged('checkout.handoff_resumed');
    await expect(action(page, 'continue_payment')).toBeVisible();
    const inspected = await post(page, 'checkout.payment', { action: 'inspect', token: handoffToken });
    expect(await inspected.json()).toMatchObject({ ok: true, value: {
      action: { kind: 'redirect', url: expect.stringMatching(/^https:\/\/fixture\.invalid\//u) },
    } });
  });

  test('single-port Vite dev loads starter modules and refuses unresolved module requests with 404', async ({ page }) => {
    const child = spawn(process.execPath, [
      '--experimental-strip-types', 'dev.mjs', '--serve-single-port',
      '--configuration', (await readFixtureProof()).configurations[0]!, '--port', '0', '--data-mode', 'fixture',
    ]);
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    try {
      const singleOrigin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += String(chunk); });
        child.once('error', rejectOrigin);
        child.once('close', code => rejectOrigin(new Error(`Single-port host exited (${code}): ${stderr}`)));
        lines.on('line', line => {
          const match = /^Fixture preview: (http:\/\/127\.0\.0\.1:[0-9]+)$/u.exec(line);
          if (match?.[1]) resolveOrigin(match[1]);
        });
      });
      const pageErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      const paymentElementRes = page.waitForResponse(res => res.url().endsWith('/api/payment-element.js'));
      await page.goto(`${singleOrigin}/api/fixtures/state/checkout.payment_form_ready`);
      expect((await paymentElementRes).status()).toBe(200);
      await expect(page.locator('[data-card-payment-element] [data-payment-element-mount]')).toBeVisible();
      expect(pageErrors).toEqual([]);

      const missingModuleRes = page.waitForResponse(res => res.url().endsWith('/client/missing-module.ts'));
      const importError = await page.evaluate(async () => {
        const missingUrl = '/client/missing-module.ts';
        try {
          await import(/* @vite-ignore */ missingUrl);
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      });
      expect(importError).not.toBeNull();
      const missingRes = await missingModuleRes;
      expect(missingRes.status()).toBe(404);
      expect(missingRes.headers()['content-type'] ?? '').toContain('application/json');

      const tsFetch = await page.evaluate(async () => {
        const tsRes = await fetch('/client/missing-module.ts');
        return { status: tsRes.status, contentType: tsRes.headers.get('content-type'), body: await tsRes.json() };
      });
      expect(tsFetch).toEqual({
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: { ok: false, code: 'starter_asset_unavailable' },
      });

      const scriptTagResPromise = page.waitForResponse(res => res.url().endsWith('/missing-script-entry'));
      await page.evaluate(() => new Promise<void>(resolveTag => {
        const script = document.createElement('script');
        script.type = 'module';
        script.src = '/missing-script-entry';
        script.addEventListener('error', () => resolveTag(), { once: true });
        script.addEventListener('load', () => resolveTag(), { once: true });
        document.head.append(script);
      }));
      const scriptTagRes = await scriptTagResPromise;
      expect(scriptTagRes.status()).toBe(404);
      expect(scriptTagRes.headers()['content-type'] ?? '').toContain('application/json');
    } finally {
      child.kill('SIGTERM');
      await Promise.race([closed, new Promise(resolveTimeout => setTimeout(resolveTimeout, 3000))]);
    }
  });

  async function withOwnedPreview(run: (address: string) => Promise<void>) {
    const tmpDir = await realpath(await mkdtemp(join(tmpdir(), 'openlup-owned-flow-')));
    const distDir = join(tmpDir, 'dist');
    const blocksRoot = fileURLToPath(new URL('../templates/owned-client/unit', import.meta.url));
    const sharedDir = fileURLToPath(new URL('../shared', import.meta.url));
    await build({
      root: blocksRoot,
      configFile: false,
      base: '/',
      logLevel: 'silent',
      resolve: { alias: { '@starter/shared': sharedDir } },
      plugins: [{
        name: 'starter-payment-element',
        resolveId: id => id === 'openlup-store-payment-element' ? { id: '/api/payment-element.js', external: true } : null,
      }],
      build: { outDir: distDir },
    });
    const ownedChild = spawn(process.execPath, [
      ...useDemoStore, 'host/server.ts', '--configuration', config.id,
      '--listen', '127.0.0.1', '--port', '0', '--data-mode', 'fixture', '--static-root', distDir,
    ]);
    const ownedClosed = once(ownedChild, 'close');
    const ownedLines = createInterface({ input: ownedChild.stdout });
    try {
      const ownedOrigin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
        let stderr = '';
        ownedChild.stderr.on('data', chunk => { stderr += String(chunk); });
        ownedChild.once('error', rejectOrigin);
        ownedChild.once('close', code => rejectOrigin(new Error(`Owned host exited (${code}): ${stderr}`)));
        ownedLines.on('line', line => {
          const match = /^Fixture preview: (http:\/\/127\.0\.0\.1:[0-9]+)$/u.exec(line);
          if (match?.[1]) resolveOrigin(match[1]);
        });
      });

      await run(ownedOrigin);
    } finally {
      ownedLines.close();
      ownedChild.kill('SIGTERM');
      await Promise.race([ownedClosed, new Promise(resolveTimeout => setTimeout(resolveTimeout, 3000))]);
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  test('sale eligibility refreshes owned product offers from the catalogue as alignment changes', async ({ page }) => {
    await withOwnedPreview(async base => {
      const store = structuredClone(config), product = store.offer.products[0]!;
      store.purchase.deliveryAlignment = 'auto_align';
      let products = [product];
      await page.route('**/api/config', route => route.fulfill({ json: { config: store } }));
      await page.route('**/api/actions/storefront.catalogue', route => route.fulfill({ json: { ok: true, value: { products } } }));
      // Supply the same per-document state as the owned SSR host on this static preview.
      await page.route('**/products**', async route => {
        const response = await route.fetch();
        const path = new URL(route.request().url()).pathname;
        const state = JSON.stringify({ catalogueProducts: products, catalogueError: null,
          offersBySku: buildSsrOffersBySku(store, base, path, products) }).replaceAll('<', '\\u003c');
        await route.fulfill({ response, body: (await response.text()).replace('</head>',
          `<script type="application/json" data-openlup-ssr>${state}</script></head>`) });
      });
      const open = () => page.getByRole('link', { name: 'View product' }).click();
      const catalogue = () => page.locator('.product-detail').getByRole('link', { name: 'Catalog' }).click();
      const offer = page.locator('.product-detail').getByText(/Subscription offer/);
      await page.goto(base + routes.catalog.en);
      await open();
      await expect(offer).toContainText('37.00 per unit / 28 days');
      products = [{ ...product, permittedPurchaseModes: ['one_time'] }];
      await catalogue();
      await open();
      await expect(page.locator('.product-detail')).toBeVisible();
      await expect(offer).toHaveCount(0);
      await catalogue();
      await expect(page.getByRole('link', { name: 'View product' })).toBeVisible();
      products = [{ ...product, unitPrice: { ...product.unitPrice, amountMinor: 5000 }, permittedPurchaseModes: ['subscription'] }];
      await open();
      await expect(offer).toContainText('47.50 per unit / 28 days');
      // Playwright disables the back/forward cache. Exercise its restore signal explicitly.
      products = [{ ...product, permittedPurchaseModes: ['one_time'] }];
      const restored = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await restored;
      await expect(page.locator('.product-detail')).toBeVisible();
      await expect(offer).toHaveCount(0);
    });
  });

  test('a product link shows the stock at the click, not when the list was opened', async ({ page }) => {
    await withOwnedPreview(async base => {
      const store = structuredClone(config), product = store.offer.products[0]!;
      delete store.purchase.deliveryAlignment;
      product.permittedPurchaseModes = ['one_time']; // The offer below is a one-time offer, also in a store that sells only subscriptions.
      // One order minimum does not reach the store's minimum product amount.
      store.offer.maxUnits = Math.max(store.offer.maxUnits, store.offer.minUnits * 2);
      store.quote.acquisition.minimumProductPayableMinor = product.unitPrice.amountMinor * store.offer.minUnits + 1;
      const smallest = smallestCart(store, product, 'one_time');
      if (!smallest.ok) throw new Error(smallest.issues[0]!.code);
      const { cart } = smallest, { quantity } = cart.lines[0]!;
      let inStock = true;
      await page.route('**/api/config', route => route.fulfill({ json: { config: store } }));
      await page.route('**/api/actions/storefront.catalogue', route => route.fulfill({ json: { ok: true, value: { products: [product] } } }));
      // Supply the same per-document state as the owned SSR host on this static preview.
      await page.route('**/products**', async route => {
        const response = await route.fetch();
        const state = JSON.stringify({ catalogueProducts: [product], catalogueError: null, offersBySku: buildSsrOffersBySku(store, base,
          new URL(route.request().url()).pathname, [product], new Map([[product.sku, { published: { one_time: { cart, unitMinor: 3900, inStock } } }]])) }).replaceAll('<', '\\u003c');
        await route.fulfill({ response, body: (await response.text()).replace('</head>',
          `<script type="application/json" data-openlup-ssr>${state}</script></head>`) });
      });
      const detail = page.locator('.product-detail'), soldOut = detail.getByRole('button', { name: 'Out of stock' });
      await page.goto(base + routes.catalog.en);
      await expect(page.locator('main .price')).toBeVisible();
      await page.getByRole('link', { name: 'View product' }).click();
      await expect(detail).toBeVisible();
      await expect(detail).toContainText(`One-time purchase from ${quantity} units`);
      await expect(detail.locator('.price')).toContainText('39.00');
      await expect(soldOut).toHaveCount(0);
      await detail.getByRole('link', { name: 'Catalog' }).click();
      inStock = false;
      await page.getByRole('link', { name: 'View product' }).click();
      await expect(soldOut).toBeDisabled();
    });
  });

  test('going back to a product page or a list shows the price of now, and a link inside the page keeps the page', async ({ page }) => {
    await withOwnedPreview(async base => {
      const store = structuredClone(config), product = store.offer.products[0]!, path = `${routes.catalog.en}/${product.slug}`;
      delete store.purchase.deliveryAlignment;
      product.permittedPurchaseModes = ['one_time'];
      // A published product, whose price in a list comes with the catalogue.
      let now = { unitMinor: 3900, inStock: true };
      const current = () => ({ ...product, minQuantity: 1, unitPrice: { ...product.unitPrice, amountMinor: now.unitMinor } });
      const cart = { schemaVersion: 1 as const, configuration: store.id, mode: 'one_time' as const, cadenceDays: null, lines: [{ sku: product.sku, quantity: 1 }] };
      await page.route('**/api/config', route => route.fulfill({ json: { config: store } }));
      await page.route('**/api/actions/storefront.catalogue', route => route.fulfill({ json: { ok: true, value: { products: [current()] } } }));
      // Supply the same per-document state as the owned SSR host on this static preview.
      await page.route('**/products**', async route => {
        const response = await route.fetch();
        const state = JSON.stringify({ catalogueProducts: [current()], catalogueError: null, offersBySku: buildSsrOffersBySku(store, base, path, [current()],
          new Map([[product.sku, { published: { one_time: { cart, ...now } } }]])) }).replaceAll('<', '\\u003c');
        await route.fulfill({ response, body: (await response.text()).replace('</head>', `<script type="application/json" data-openlup-ssr>${state}</script></head>`) });
      });
      const detail = page.locator('.product-detail'), price = page.locator('main .price'), quantity = detail.locator('#product-quantity');
      await page.goto(base + path);
      await expect(price).toContainText('39.00');
      // A link to a place on the same page also makes a history entry. It must not lose what the buyer typed.
      await quantity.fill('2');
      for (const hash of ['#one', '#two']) await page.evaluate(to => { location.hash = to; }, hash);
      await page.goBack();
      await page.waitForLoadState('networkidle');
      await expect(quantity).toHaveValue('2');
      for (const [index, link] of ['Cart', 'Catalog'].entries()) {
        await page.locator('header').getByRole('link', { name: link, exact: true }).click();
        await expect(detail).toHaveCount(0);
        now = { unitMinor: 4500 + index * 100, inStock: index === 0 };
        await page.goBack();
        await expect(detail).toBeVisible();
        await expect(price).toContainText(index ? '46.00' : '45.00');
        await expect(detail.getByRole('button', { name: 'Out of stock' })).toHaveCount(index);
      }
      await page.goto(base + routes.catalog.en);
      await expect(price).toContainText('46.00');
      await page.getByRole('link', { name: 'View product' }).click();
      await expect(detail).toBeVisible();
      now = { unitMinor: 4700, inStock: true };
      await page.goBack();
      await expect(detail).toHaveCount(0);
      await expect(price).toContainText('47.00');
    });
  });

  test('the large price is the price of the published offer, and without one the price of the smallest order', async ({ browser }) => {
    const { currency } = config.market, plan = config.offer.defaultCadenceDays, other = config.offer.cadenceDays.find(days => days !== plan) ?? plan;
    const text = (minor: number) => formatAmount(toDisplayAmount(minor, currency), { locale: 'en' });
    await withOwnedPreview(async base => {
      const show = async (mode: 'one_time' | 'subscription', path: (slug: string) => string, run: (page: Page, asked: Request[]) => Promise<void>,
        published?: { days: number | null; units?: number }, file: { minimum?: number; discount?: number; most?: number } = {}) => {
        const store = structuredClone(config), product = store.offer.products[0]!, page = await browser.newPage(), asked: Request[] = [];
        product.permittedPurchaseModes = [mode];
        if (published) product.unitPrice.amountMinor = 2900;
        if (file.minimum) store.quote.acquisition.minimumProductPayableMinor = file.minimum;
        if (file.discount) store.offer.subscriptionDiscountBps = file.discount;
        if (file.most) store.offer.maxUnits = file.most;
        try {
          await page.route('**/api/config', route => route.fulfill({ json: { config: store } }));
          await page.route('**/api/actions/storefront.catalogue', route => route.fulfill({ json: { ok: true, value: { products: [product] } } }));
          // Supply the same per-document state as the owned SSR host on this static preview.
          await page.route('**/products**', async route => {
            const cart = published && { schemaVersion: 1 as const, configuration: store.id, mode, cadenceDays: published.days, lines: [{ sku: product.sku, quantity: published.units ?? 1 }] };
            const response = await route.fetch(), offersBySku = buildSsrOffersBySku(store, base, new URL(route.request().url()).pathname, [product],
              new Map([[product.sku, { published: cart ? { [mode]: { cart, unitMinor: 2750, inStock: true } } : {} }]]));
            const state = JSON.stringify({ catalogueProducts: [product], catalogueError: null, offersBySku }).replaceAll('<', '\\u003c');
            await route.fulfill({ response, body: (await response.text()).replace('</head>', `<script type="application/json" data-openlup-ssr>${state}</script></head>`) });
          });
          await page.route('**/api/actions/offer.validate', route => {
            asked.push(route.request());
            return published ? route.fulfill({ json: { ok: false, code: 'quantity_invalid' } }) : route.continue();
          });
          await page.goto(base + path(product.slug));
          await run(page, asked);
        } finally { await page.close(); }
      };
      const priced = async (page: Page, asked: Request[]) => {
        await page.waitForLoadState('networkidle');
        await expect(page.locator('.product-detail .price')).toHaveText(text(2750));
        expect(asked).toEqual([]);
      };
      const detail = (slug: string) => `${routes.catalog.en}/${slug}`;
      await show('one_time', detail, priced, { days: null });
      await show('subscription', detail, priced, { days: plan });
      // The introductory offer does not continue on this plan. After an operator ended that offer, buyers can take it.
      await show('subscription', detail, priced, { days: other });
      // One unit costs less than the minimum, but not by the smaller discount in the store's file.
      await show('subscription', detail, priced, { days: plan, units: 2 }, { minimum: 2800, discount: 100 });
      // One unit reaches the minimum, but not by the larger discount in the store's file, and a buyer can take only one.
      await show('subscription', detail, priced, { days: plan }, { minimum: 2600, discount: 3000, most: 1 });
      for (const mode of config.offer.products[0]!.permittedPurchaseModes) for (const path of [detail, () => routes.catalog.en]) {
        await show(mode, path, async (page, asked) => {
          await expect.poll(() => asked.length).toBe(1);
          expect(asked[0]!.postDataJSON().cart).toMatchObject({ mode, cadenceDays: mode === 'subscription' ? plan : null, lines: [{ quantity: config.offer.minUnits }] });
          const answer = await (await asked[0]!.response())!.json();
          await expect(page.locator('main .price')).toHaveText(answer.ok ? text(answer.value.lines[0].unitMinor) : 'Price unavailable');
        });
      }
    });
  });

  test('a store that sells only subscriptions shows prices and fills the cart from a product page in both clients', async ({ browser }) => {
    const store = structuredClone(config);
    for (const product of store.offer.products) product.permittedPurchaseModes = ['subscription'];
    const product = store.offer.products[0]!, { en } = product.name;
    await withOwnedPreview(async ownedOrigin => {
      for (const address of [origin, ownedOrigin]) {
        const page = await browser.newPage();
        try {
          await page.route('**/api/config', route => route.fulfill({ json: { config: store } }));
          await page.route('**/api/actions/storefront.catalogue', route => route.fulfill({ json: { ok: true, value: { products: store.offer.products } } }));
          await page.goto(address + routes.catalog.en);
          await expect(page.getByRole('heading', { name: en!, exact: true })).toBeVisible();
          await expect(page.locator('main .price')).toHaveCount(store.offer.products.length);
          for (const price of await page.locator('main .price').all()) await expect(price).toHaveText(/[0-9]/u);
          await page.goto(`${address}${routes.catalog.en}/${product.slug}`);
          await page.getByRole('spinbutton').first().fill(String(store.offer.minUnits));
          await page.getByRole('button', { name: /add to cart/iu }).first().click();
          await page.goto(address + routes.cart.en);
          await expect(page.locator('[data-openlup-action="proceed_to_checkout"]')).toBeVisible();
          const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), `neutral-store:cart:v1:${store.id}`);
          expect(saved).toMatchObject({ mode: 'subscription', cadenceDays: store.offer.defaultCadenceDays });
        } finally { await page.close(); }
      }
    });
  });

  test('sale eligibility preserves reloaded drafts until explicit conversion in both clients', async ({ browser }) => {
    await withOwnedPreview(async ownedOrigin => {
      for (const address of [origin, ownedOrigin]) {
        const page = await browser.newPage();
        try {
          const store = structuredClone(config), product = store.offer.products[0]!;
          store.purchase.deliveryAlignment = 'auto_align';
          store.offer.purchaseSelectionVersion = 2;
          store.quote.acquisition.enabled = store.features.acquisition = false;
          store.offer.bundleOffers = [{ code: 'BOX', title: { en: 'Set', pl: 'Zestaw' },
            permittedPurchaseModes: ['one_time', 'subscription'], contents: [{ sku: product.sku, quantity: store.offer.minUnits }] }];
          const key = `neutral-store:cart:v1:${store.id}`;
          const bundle = { schemaVersion: 2, configuration: store.id,
            lines: [{ lineKey: 'saved', bundle: { code: 'BOX' }, mode: 'subscription', quantity: 1 }],
            subscription: { offerVersion: 'classic', cadenceDays: store.offer.defaultCadenceDays } };
          const single = { schemaVersion: 1, configuration: store.id, mode: 'subscription',
            cadenceDays: store.offer.defaultCadenceDays, lines: [{ sku: product.sku, quantity: store.offer.minUnits }] };
          const read = () => page.evaluate(k => JSON.parse(localStorage.getItem(k) ?? 'null'), key);
          await page.route('**/api/config', route => route.fulfill({ json: { config: store } }));
          let release!: () => void;
          const gate = new Promise<void>(resolve => { release = resolve; });
          let state = 'one_time', quotes = 0;
          await page.route('**/api/actions/storefront.catalogue', async route => {
            await gate;
            const products = state === 'empty' ? [] : [{ ...product, permittedPurchaseModes: [state] }];
            await route.fulfill({ json: state === 'failed' ? { ok: false, code: 'host_binding_required' } : { ok: true, value: { products } } });
          });
          await page.route('**/api/actions/offer.validate', route => {
            quotes++;
            return route.fulfill({ json: { ok: false, code: 'purchase_mode_unavailable' } });
          });
          await page.addInitScript(({ key, bundle }) => {
            if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(bundle));
          }, { key, bundle });
          await page.goto(address + routes.cart.en);
          await expect(page.getByText('Loading…', { exact: true }).first()).toBeVisible();
          const recurrence = page.locator('option[value="subscription"], [data-line-cadence], [data-plan-cadence], [data-add-alternate]');
          await expect(recurrence).toHaveCount(0);
          release();
          const lineMode = page.locator('[data-line-mode]');
          await expect(lineMode).toHaveValue('');
          await page.reload();
          await expect(lineMode).toHaveValue('');
          await expect(recurrence).toHaveCount(0);
          expect(await read()).toEqual(bundle);
          expect(quotes).toBe(0);
          await lineMode.selectOption('one_time');
          await expect.poll(read).toEqual({ schemaVersion: 2, configuration: store.id, lines: [{ ...bundle.lines[0], mode: 'one_time' }] });
          await expect(lineMode).toHaveValue('one_time');
          await expect(recurrence).toHaveCount(0);
          await page.evaluate(({ key, single }) => localStorage.setItem(key, JSON.stringify(single)), { key, single });
          await page.goto(address + routes.builder.en);
          await expect(page.locator('select[name="mode"]')).toHaveValue('');
          await expect(page.locator('select[name="cadenceDays"]')).toBeHidden();
          await expect(page.locator('option[value="subscription"]')).toHaveCount(0);
          expect(await read()).toEqual(single);
          await page.locator('select[name="mode"]').selectOption('one_time');
          await expect(page.locator('select[name="mode"]')).toHaveValue('one_time');
          expect(await read()).toEqual(single);
          await page.goto(address + routes.cart.en);
          const cartMode = page.locator('select[name="mode"]');
          await expect(cartMode).toHaveValue('');
          await expect(recurrence).toHaveCount(0);
          expect(await read()).toEqual(single);
          await cartMode.selectOption('one_time');
          if (address === origin) await page.getByRole('button', { name: 'Update', exact: true }).click();
          await expect.poll(read).toEqual({ ...single, mode: 'one_time', cadenceDays: null });
          state = 'subscription';
          await page.evaluate(({ key, bundle }) => localStorage.setItem(key, JSON.stringify(bundle)), { key, bundle });
          await page.reload();
          await expect(lineMode).toHaveValue('subscription');
          await expect(page.locator('[data-plan-cadence]')).toBeVisible();
          expect(await read()).toEqual(bundle);
          state = 'one_time';
          await page.locator('a[href="/products"]').first().click();
          await expect(page.locator('[data-bundle-code="BOX"]')).toBeVisible();
          await expect(recurrence).toHaveCount(0);
          for (state of ['empty', 'failed']) {
            store.offer.independentRenewals = true;
            await page.evaluate(({ key, bundle }) => localStorage.setItem(key, JSON.stringify(bundle)), { key, bundle });
            await page.goto(address + routes.cart.en);
            await expect(lineMode).toBeDisabled();
            await expect(recurrence).toHaveCount(0);
            expect(await read()).toEqual(bundle);
            await page.getByRole('button', { name: 'Remove', exact: true }).click();
            await expect.poll(async () => (await read()).lines).toEqual([]);
            await page.goto(address + routes.catalog.en);
            await expect(page.locator('main h1').first()).toBeVisible();
            await expect(page.locator('[data-bundle-code], .product-card')).toHaveCount(0);
          }
          await page.goto(address + routes.account.en);
          await expect(page.getByRole('link', { name: 'Sign in', exact: true }).last()).toBeVisible();
        } finally { await page.close(); }
      }
    });
  });

  test('owned account reloads the requested order and discards a late response across sessions', async ({ page }) => {
    await withOwnedPreview(async base => {
      const id = '44444444-4444-4444-8444-444444444444';
      const url = base + '/account?order=' + id;
      const path = '**/api/actions/account.orderDetail';
      await page.request.get(base + '/api/fixtures/state/account.signed_in', { maxRedirects: 0 });
      await page.goto(url);
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('OL-444444');
      await page.reload();
      await expect(dialog).toContainText('OL-444444');
      await page.keyboard.press('Escape');
      await expect(page).toHaveURL(base + '/account');
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const late = await stubFirst(page, path, async route => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response });
      });
      await page.goto(url);
      await expect.poll(() => late.hits).toBe(1);
      await page.route('**/api/actions/account.read', route => route.fulfill({ json: { ok: false, code: 'customer_session_required' } }));
      await page.evaluate(() => new BroadcastChannel('openlup:cart-session-changed').postMessage(null));
      await expect(page.getByRole('link', { name: 'Sign in', exact: true }).last()).toHaveAttribute('href', new RegExp(id));
      release();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator('body')).not.toContainText('OL-444444');
    });
  });

  test('owned account contact stays read-only across support and privacy tabs', async ({ page }) => {
    await withOwnedPreview(async base => {
      const actions: string[] = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith('/api/actions/')) actions.push(path.slice('/api/actions/'.length));
      });
      const signedIn = await page.request.get(base + '/api/fixtures/state/account.signed_in', { maxRedirects: 0 });
      expect(signedIn.status()).toBe(303);
      const accounts = [
        {
          locale: 'en', path: '/account', instruction: 'Contact the store by email',
          support: 'You can’t send a support request here.',
          privacy: 'You can’t request a data export or account deletion here.',
        },
        {
          locale: 'pl', path: '/konto', instruction: 'Skontaktuj się ze sklepem e-mailem',
          support: 'Tutaj nie można wysłać zgłoszenia do obsługi sklepu.',
          privacy: 'Tutaj nie można zgłosić prośby o eksport danych ani usunięcie konta.',
        },
      ].filter(({ locale }) => (config.market.locales as readonly string[]).includes(locale));
      // The demo store has the languages of owned/market.config.ts.
      expect(accounts.length).toBeGreaterThan(0);
      for (const contact of [undefined, 'help@example.test']) {
        await page.route('**/api/config', async route => {
          const response = await route.fetch();
          const body = await response.json();
          if (contact === undefined) delete body.config.supportEmail;
          else body.config.supportEmail = contact;
          await route.fulfill({ response, json: body });
        });
        for (const copy of accounts) {
          await page.goto(base + copy.path);
          for (const tab of ['support', 'privacy', 'support', 'privacy'] as const) {
            await page.getByTestId(`account-tab-${tab}`).click();
            const panel = page.getByTestId(`account-${tab}`);
            const message = contact ? `${copy.instruction} ${contact}` : copy[tab];
            await expect(panel.locator('p')).toHaveText(tab === 'support'
              ? ['Jan Kowalski — buyer@example.test', message]
              : [message]);
            await expect(panel.locator('a')).toHaveAttribute('href', copy.path === '/konto' ? routes.support.pl : routes.support.en);
            await expect(panel.locator('form, textarea, input, button, [role="status"]')).toHaveCount(0);
          }
        }
        await page.unroute('**/api/config');
      }
      expect(actions).toContain('account.read');
      expect(actions.filter(action => !['account.read', 'account.orders', 'account.paymentMethods'].includes(action))).toEqual([]);
    });
  });

  test('an owned cart says that tax comes later also while its price changed, and one refresh opens the checkout again', async ({ page }) => {
    await withOwnedPreview(async base => {
      let extraMinor = 0;
      await page.route('**/api/actions/offer.validate', async route => {
        const response = await route.fetch();
        const { value } = await response.json();
        for (const name of ['taxMinor', 'expectedTotal', 'quoteAcceptance', 'renewalNotice']) delete value[name];
        Object.assign(value, { taxIncluded: false, shippingMinor: value.shippingMinor + extraMinor, totalMinor: value.totalMinor + extraMinor });
        value.quoteView = projectStarterQuoteView({ ...value, notAcceptableReason: 'tax_calculated_at_address' });
        await route.fulfill({ response, json: { ok: true, value } });
      });
      const state = (name: string) => page.locator(`[data-openlup-state="${name}"]`);
      const action = (name: string) => page.locator(`[data-openlup-action="${name}"]`);
      const total = page.locator('.payable-total');
      await page.goto(`${base}/cart?mode=subscription&line=${config.offer.products[0]!.sku}%3A1`);
      await expect(state('consent_required')).toBeVisible();
      await expect(total).toContainText('excl. tax');
      const before = await total.innerText();
      extraMinor = 137;
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('openlup:quote-sync')));
      await expect(state('quote_price_changed')).toBeVisible();
      expect(await total.innerText()).not.toBe(before);
      await expect(total).toContainText('excl. tax');
      await expect(page.locator('[data-tax-pending-address]')).toBeVisible();
      await expect(action('proceed_to_checkout')).toHaveCount(0);
      await action('refresh_quote').click();
      await expect(state('consent_required')).toBeVisible();
      await page.locator('[data-openlup-field="terms_accepted"]').check();
      await action('proceed_to_checkout').click();
      await expect(page).toHaveURL(`${base}/checkout`);
    });
  });

  test('checkout recipe compares a quiz, cart and direct box before a three-step purchase', async ({ page }) => {
    await withOwnedPreview(async base => {
      const first = config.offer.products[0]!.sku;
      const qty = page.locator(`input[name="${first}"]`);
      const proceed = page.locator('[data-openlup-action="proceed_to_checkout"]');
      const place = page.locator('[data-openlup-action="place_order"]');
      const terms = page.locator('[name="termsAccepted"]');
      const requests: Request[] = [];
      page.on('request', request => { if (request.url().endsWith('/api/actions/checkout.create')) requests.push(request); });
      const quote = () => page.waitForResponse(response => response.url().endsWith('/api/actions/offer.validate'));
      const buildBox = base + '/build-your-box';
      await page.setViewportSize({ width: 320, height: 800 });

      await test.step('a direct checkout link distinguishes unavailable products and excess units before the form', async () => {
        for (const [query, code, message] of [
          ['line=UNKNOWN-SKU-0%3A1', 'unknown_sku', 'no longer in this catalogue'],
          [`line=${first}%3A12&line=${config.offer.products[1]!.sku}%3A1`, 'maximum_units', '12'],
        ] as const) {
          await page.goto(`${base}/checkout?mode=one_time&${query}`);
          await expect(page.locator(`[data-refusal-code="${code}"]`)).toContainText(message);
          await expect(place).toHaveCount(0);
          await expect(page).toHaveURL(base + '/checkout');
          await expect(page.locator('[data-payment-element-host]')).toHaveCount(1);
        }
        expect(requests).toHaveLength(0);
      });

      await test.step('a valid direct checkout link persists the cart and cleans the address on apply and same', async () => {
        await page.goto(`${base}/checkout?mode=one_time&line=${first}%3A1`);
        await expect(place).toBeVisible();
        await expect(page).toHaveURL(base + '/checkout');
        await page.goto(base + '/cart');
        await expect(qty).toHaveValue('1');
        await page.goto(`${base}/checkout?mode=one_time&line=${first}%3A1`);
        await expect(place).toBeVisible();
        await expect(page).toHaveURL(base + '/checkout');
        await page.reload();
        await expect(place).toBeVisible();
        await page.evaluate(() => localStorage.clear());
      });

      await test.step('fixture_preview switches mode without losing the selection', async () => {
        await page.goto(buildBox);
        await expect(proceed).toBeEnabled();
        const refreshed = quote();
        await page.locator('select[name="mode"]').selectOption('subscription');
        expect((await (await refreshed).json()).value.mode).toBe('subscription');
        await expect(page.locator('[data-openlup-value="recurring_total"]')).toBeVisible();
        await expect(qty).toHaveValue('1');
        await page.locator('select[name="mode"]').selectOption('one_time');
        await expect(proceed).toBeEnabled();
      });

      await test.step('fixture_preview rejects an unsellable box before asking for checkout', async () => {
        await qty.fill('0');
        await expect(proceed).toBeDisabled();
        await expect(page.locator('.summary')).toHaveCount(0);
        await qty.fill('1');
        await expect(proceed).toBeEnabled();
        await page.getByRole('button', { name: 'Save box to cart' }).click();
        await expect(page).toHaveURL(base + '/cart');
      });

      await test.step('quiz offers a replacement and preserves the cart until the buyer decides', async () => {
        for (const accept of [false, true]) {
          await page.goto(buildBox + '?quiz=1');
          await qty.fill('2');
          await page.getByRole('button', { name: 'Compare with cart' }).click();
          const choice = page.locator('.selection-entry');
          await expect(choice).toBeFocused();
          await expect(choice).toContainText('× 2');
          await expect(choice).toContainText('× 1');
          await expect(proceed).toHaveCount(0);
          const cartReply = quote();
          await choice.getByRole('button', { name: accept ? 'Use the selection from the link' : 'Keep my cart' }).click();
          await expect(qty).toHaveValue(accept ? '2' : '1');
          const result = await (await cartReply).json();
          expect(result.value.lines[0]).toMatchObject({ sku: first, quantity: accept ? 2 : 1 });
        }
      });

      const cartValue = await page.locator('[data-openlup-value="payable_total"] dd').innerText();
      const directReply = quote();
      await page.goto(buildBox);
      const direct = await (await directReply).json();
      expect(direct.value.lines[0]).toMatchObject({ sku: first, quantity: 2 });
      await expect(page.locator('[data-openlup-value="payable_total"] dd')).toHaveText(cartValue);
      await test.step('fixture_preview permits the address form while tax is pending', async () => {
        // Model the address-dependent quote in the inclusive demo. The US
        // PostgreSQL journey separately exercises the real destination resolver.
        await page.route('**/api/actions/offer.validate', async route => {
          const response = await route.fetch();
          const { value } = await response.json();
          delete value.taxMinor;
          delete value.expectedTotal;
          delete value.quoteAcceptance;
          value.taxIncluded = false;
          value.quoteView = projectStarterQuoteView({ ...value, notAcceptableReason: 'tax_calculated_at_address' });
          await route.fulfill({ response, json: { ok: true, value } });
        });
        await page.reload();
        await expect(page.locator('[data-tax-pending-address]')).toBeVisible();
        await page.unroute('**/api/actions/offer.validate');
        await proceed.click();
        await expect(page.locator('[name="email"]')).toBeFocused();
        await expect(place).toBeDisabled();
      });

      await page.goto(base + '/checkout?layout=steps');
      const next = page.getByRole('button', { name: 'Continue', exact: true });
      const fill = async (values: Record<string, string>) => {
        for (const [name, value] of Object.entries(values)) await page.locator(`input[name="${name}"]`).fill(value);
      };
      await next.click();
      await expect(page.locator('[name="email"]')).toBeFocused();
      await expect(place).toBeHidden();
      await fill({ email: 'recipe@example.test', firstName: 'Alex', lastName: 'Nelson', phone: '+15550102020' });
      await next.click();
      await expect(page.locator('[data-checkout-step="2"]')).toBeFocused();
      await fill({ line1: '10 Main Street', city: 'Portland', postalCode: '97205' });
      await next.click();
      await expect(page.locator('[data-checkout-step="3"]')).toBeFocused();
      await terms.check();
      await expect(place).toBeEnabled();
      await page.getByRole('button', { name: 'Back' }).click();
      const updated = quote();
      await fill({ city: 'Seattle' });
      await next.click();
      const fresh = await (await updated).json();
      expect(fresh.value.quote.contractVersion).toBe(direct.value.quote.contractVersion);
      await expect(terms).not.toBeChecked();
      await expect(place).toBeDisabled();
      expect(requests).toHaveLength(0);
      await terms.check();
      await place.click();
      await expect(page.locator('[data-openlup-action="continue_payment"]')).toBeVisible();
      expect(requests).toHaveLength(1);
      expect(requests[0]!.postDataJSON()).toMatchObject({ city: 'Seattle', expectedTotal: fresh.value.expectedTotal,
        cart: { mode: 'one_time', lines: [{ sku: first, quantity: 2 }] } });

      await test.step('a refused direct checkout link still surfaces saved continuation', async () => {
        await page.goto(`${base}/checkout?mode=one_time&line=UNKNOWN-SKU-0%3A1`);
        await expect(page.locator('[data-refusal-code="unknown_sku"]')).toContainText('no longer in this catalogue');
        await expect(page).toHaveURL(base + '/checkout');
        await expect(page.locator('[data-checkout-continuation]')).toBeVisible();
        await expect(page.locator('[data-openlup-action="continue_payment"]')).toBeVisible();
      });
    });
  });

  test.describe('owned account', () => {
    test.use({ timezoneId: 'UTC' });

    test('reviews the unpaid renewal and reconciles one lost authorization in both views', async ({ page }) => {
      const orderRef = randomUUID(), subscriptionRef = randomUUID();
      const renewal = { orderRef, subscriptionRef, total: { currency: 'USD', amountMinor: 2731 },
        failedAttempts: 1, automaticRetryLimit: 3, nextRetryAt: '2027-01-02T10:00:00Z' };
      const requests: Request[] = [];
      let scheduled = false;
      await page.route('**/api/actions/payment.recover', async route => {
        requests.push(route.request());
        if (route.request().postDataJSON().action === 'authorize') {
          scheduled = true;
          return route.abort();
        }
        await route.fulfill({ json: { ok: true, value: scheduled
          ? { state: 'authorized_retry', renewal: { ...renewal, phase: 'scheduled', nextRetryAt: '2027-01-01T10:00:00Z' } }
          : { state: 'awaiting_confirmation', renewal } } });
      });
      await withOwnedPreview(async owned => {
        for (const base of [origin, owned]) {
          scheduled = false;
          requests.length = 0;
          const repair = base + '/account/payment/recover';
          const authorize = page.getByRole('button', { name: base === origin ? 'Authorize sandbox recovery' : 'Authorize payment retry' });
          await page.goto(repair + '?token=' + 'A'.repeat(43));
          const detail = page.getByText(`Order ${orderRef} $27.31 Subscription ${subscriptionRef}`);
          await expect(detail).toBeVisible();
          await expect(detail).toContainText('Failed attempts so far: 1. Up to 3 automatic retries per renewal.');
          await expect(detail).toContainText('Next eligible attempt: 1/2/2027');
          await expect(detail).toContainText('Confirming requests one retry now. It can happen before the scheduled date.');
          expect(requests.map(request => request.postDataJSON().action)).toEqual(['read']);
          expect(requests[0]!.postDataJSON()).toMatchObject({ includeDetails: true });
          await authorize.click();
          await expect(detail.filter({ hasText: 'Retry scheduled.' })).toBeVisible();
          await expect(detail).toContainText('Next eligible attempt: 1/1/2027');
          await expect(detail).not.toContainText('Confirming requests one retry now.');
          await expect(authorize).toHaveCount(0);
          expect(requests.map(request => request.postDataJSON().action)).toEqual(['read', 'authorize', 'read']);
          for (const request of requests.slice(1)) expect(request.postDataJSON()).toMatchObject({
            orderRef, token: 'A'.repeat(43), includeDetails: true, expectedAttempt: renewal.failedAttempts,
          });

          // A different account selection cannot spend the credential retained from that link.
          if (base === owned) {
            await page.goto(base + '/api/fixtures/state/account.renewal_refused');
            await page.getByRole('link', { name: 'Resolve payment issue' }).click();
          } else await page.goto(repair + '?orderRef=' + randomUUID());
          await expect(page.getByText('Ask support for a fresh link for this renewal.')).toBeVisible();
          await expect(authorize).toHaveCount(0);
          expect(requests).toHaveLength(3);
        }
      });
    });

    test('reviews one agreement and retries the same lost skip in both account views', async ({ page }) => {
      const now = '2027-01-01T10:00:00Z', subscriptionRef = randomUUID(), careRevision = 'a'.repeat(64);
      let claimed = false;
      await page.clock.setFixedTime(new Date(now));
      await page.route('**/api/actions/account.read', async route => {
        const response = await route.fetch(), json = await response.json();
        const subscriptions = json.value.renewal.subscriptions;
        subscriptions.push({ ...subscriptions[0], subscriptionId: subscriptionRef, careRevision, cadenceDays: 56,
          chargeAt: '2027-02-26T10:00:00Z',
          nextCycleAt: '2027-02-26T10:00:00Z', editCutoffAt: '2027-02-23T10:00:00Z',
          nextCharge: { source: 'retained_terms', currency: 'USD', amountMinor: 1609, chargeAt: '2027-02-26T10:00:00Z',
            itemAmountMinor: 1109, discountMinor: 0, shippingMinor: 500, amountBasis: 'exclusive', taxStatus: 'pending',
            ...(claimed && { source: 'frozen_claim', amountMinor: 1709, taxMinor: 100, amountBasis: 'inclusive', taxStatus: 'fixed' }) } });
        await route.fulfill({ response, json });
      });
      const attempts: Request[] = [], addresses: Request[] = [];
      await page.route('**/api/actions/subscription.address', async route => {
        addresses.push(route.request());
        if (addresses.length === 1) return route.abort();
        await route.fulfill({ status: 409, json: { ok: false, code: addresses.length === 2 ? 'payment_blocked' : 'starter_input_invalid' } });
      });
      await page.route('**/api/actions/subscription.command', async route => {
        attempts.push(route.request());
        if (attempts.length === 1) return route.abort();
        await route.fulfill({ status: 409, json: { ok: false, code: 'starter_subscription_stale' } });
      });
      await withOwnedPreview(async owned => {
        for (const base of [origin, owned]) {
          claimed = false;
          attempts.length = addresses.length = 0;
          const managed = base === origin;
          await page.goto(base + '/api/fixtures/state/account.renewal_upcoming');
          await page.goto(base + '/account?sub=' + subscriptionRef);
          const card = page.locator(`[data-subscription${managed ? '' : '-card'}="${subscriptionRef}"]`);
          await expect(card).toBeFocused();
          await expect(card.getByRole('heading', { name: subscriptionRef })).toBeVisible();
          await expect(card.locator('[name=subscriptionRef]')).toHaveCount(0);
          await expect(card).toContainText('Items — $11.09');
          await expect(card).toContainText('Shipping — $5.00');
          await expect(card).toContainText('Estimate before any additional tax — $16.09');
          if (managed) await card.getByRole('button', { name: 'Skip one delivery' }).click();
          const review = managed ? page.getByRole('dialog') : card;
          await expect(review).toContainText('Skip Feb 26, 2027. Renew on Apr 23, 2027.');
          await expect(review).toContainText('Estimated renewal before tax $16.09');
          await review.getByRole('button', { name: managed ? 'Skip one delivery' : 'Skip delivery' }).click();
          const retrySkip = card.getByRole('button', { name: managed ? /Try again — Skip/ : 'Retry pending action — Skip delivery' });
          await expect(retrySkip).toBeVisible();
          if (!managed) await card.getByText('Update delivery address', { exact: true }).click();
          const form = card.locator('form').filter({ has: page.locator('input[type=tel]') });
          await form.getByLabel(managed ? 'First name' : 'Recipient name').fill('Alex');
          await form.getByLabel(managed ? 'Street and building' : 'Street address').fill('Main Street 2');
          await form.getByLabel('Postal code').fill('00-001');
          await form.getByLabel('City').fill('Example City');
          await form.getByLabel('Phone').fill('+12025550143');
          const save = form.getByRole('button', { name: managed ? 'Save' : 'Save address', exact: true });
          await save.click();
          const retryAddress = card.getByRole('button', { name: managed ? /Try again — Change subscription destination/ : 'Retry pending action — Update delivery address' });
          await expect(retryAddress).toBeVisible();
          await expect(retrySkip).toBeVisible();
          await retryAddress.click();
          const notice = managed ? card : page.getByRole('alert').filter({ hasText: /locked|delivery address/ });
          await expect(notice).toContainText('Check again after processing.');
          expect(addresses[1]!.headers()['idempotency-key']).toBe(addresses[0]!.headers()['idempotency-key']);
          expect(addresses[1]!.postDataJSON()).toEqual(addresses[0]!.postDataJSON());
          await save.click();
          await expect(notice).toContainText('Check the delivery address');
          await retrySkip.click();
          await expect(page.getByText(/This subscription or address changed/).first()).toBeVisible();
          expect(attempts.map(req => req.postDataJSON())).toEqual([0, 1].map(() => ({
            subscriptionRef, careRevision, action: 'skip', ...(managed && { locale: 'en' }),
          })));
          expect(attempts[1]!.headers()['idempotency-key']).toBe(attempts[0]!.headers()['idempotency-key']);
          claimed = true;
          await page.reload();
          await expect(card).toContainText('Fixed renewal amount — $17.09');
          await expect(card).not.toContainText(/Pending (renewal )?payment|Next charge:|\$16\.09/);
        }
      });
    });

    test('limits date edits to a chosen renewal and keeps direct cancellation', async ({ page }) => {
      await withOwnedPreview(async base => {
        const writes: Request[] = [];
        const clock = storefrontFixtureStates.find(state => state.id === 'account.delivery_late')!.clock;
        await page.clock.setFixedTime(new Date(clock));
        page.on('request', request => {
          if (/\/api\/actions\/(subscription\.|account\.(paymentMethodSetup|deliveryAlignmentConfirm))/u.test(request.url())) writes.push(request);
        });
        await page.route('**/api/actions/account.read', async route => {
          const response = await route.fetch();
          const json = await response.json();
          const sub = json.value.renewal.subscriptions[0];
          sub.chargeAt = sub.nextCharge.chargeAt = '2027-01-25T12:00:00.000Z';
          if (sub.status === 'paused') sub.nextCharge.source = 'frozen_obligation';
          await route.fulfill({ response, json });
        });
        await page.goto(base + '/api/fixtures/state/account.delivery_late');
        const card = page.locator('[data-subscription-card]');
        await expect(card).toContainText('Late delivery protection');
        await page.getByRole('button', { name: 'View details & timeline' }).first().click();
        await expect(page.getByRole('dialog')).toContainText('Delivered');
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(card).toContainText('Next charge: Jan 25, 2027');
        await expect(card).toContainText('No arrival date has been promised');
        await expect(card.getByTestId('subscription-editor-entries')).toContainText('× 1');
        await expect(card.getByRole('link', { name: 'Edit package', exact: true })).toHaveAttribute('href',
          routes.classicEdit.en + '?subscription=' + await card.getAttribute('data-subscription-card'));
        await expect(card.getByRole('button', { name: /Edit schedule|Modify items|Confirm replacement delivery/u })).toHaveCount(0);
        await expect(card.getByRole('spinbutton')).toHaveCount(0);
        const slide = action(page, 'reschedule_delivery');
        const date = card.getByLabel('New renewal date');
        await expect(slide).toBeDisabled();
        await stubFirst(page, '**/api/actions/subscription.command', route => route.fulfill({
          status: 409, json: { ok: false, code: 'subscription_lifecycle_invalid_slide' },
        }));
        await date.fill('2027-01-16');
        expect(writes).toHaveLength(0);
        await slide.click();
        const guidance = page.getByRole('alert').filter({ hasText: 'Choose a different renewal date' });
        await expect(guidance).toContainText('3–60 days from now');
        await expect(date).toHaveValue('2027-01-16');
        await date.fill('2027-02-20');
        expect(writes).toHaveLength(1);
        await slide.click();
        await expect(card).toContainText('Next renewal: Feb 20, 2027');
        await expect(guidance).toHaveCount(0);
        await expect(card).toContainText('Next charge: Jan 25, 2027');
        await expect(slide).toBeDisabled();
        const subscriptionRef = await card.getAttribute('data-subscription-card');
        expect(writes.map(request => request.postDataJSON())).toEqual([
          { subscriptionRef, action: 'slide', newNextCycleAt: '2027-01-16T12:00:00.000Z' },
          { subscriptionRef, action: 'slide', newNextCycleAt: '2027-02-20T12:00:00.000Z' },
        ]);
        await card.getByRole('button', { name: 'Cancel subscription' }).click();
        await card.getByRole('button', { name: 'Proceed to cancel' }).click();
        await expect(card.locator('[data-care-state="cancelled"]')).toBeVisible();
        const schedule = /Next renewal|Next charge|Late delivery protection|No arrival date has been promised/u;
        await expect(card).not.toContainText(schedule);
        await expect(card).not.toContainText(/Feb 20, 2027|Jan 25, 2027/u);
        await expect(card.getByRole('link', { name: 'Edit package', exact: true })).toHaveCount(0);
        expect(writes).toHaveLength(3);
        expect(writes[2]!.url()).toBe(base + actionPath('subscription.cancelDirect'));
        expect(writes[2]!.postDataJSON()).toEqual({ subscriptionRef });

        await page.goto(base + '/api/fixtures/state/account.delivery_late');
        await card.getByRole('button', { name: 'Pause', exact: true }).click();
        await expect(card.locator('[data-care-state="paused"]')).toBeVisible();
        await expect(card).not.toContainText(schedule);
        await expect(card).toContainText('Pending renewal payment: Jan 25, 2027');
      });
    });

    test('distinguishes partial, empty and failed method reads without offering setup', async ({ page }) => {
      await withOwnedPreview(async base => {
        const panel = page.getByTestId('account-payment-methods');
        const method = { id: 'one', brand: 'wallet', last4: null, expMonth: null, expYear: null, isDefault: null };
        for (const [result, message] of [
          [{ ok: true, value: { methods: [method], setupAvailable: true } }, 'WALLET'],
          [{ ok: true, value: { methods: [] } }, 'No saved payment methods found.'],
          [{ ok: false, code: 'starter_payment_methods_unavailable' }, 'We could not load your saved payment methods.'],
        ] as const) {
          await page.route('**/api/actions/account.paymentMethods', route => route.fulfill({ json: result }));
          await page.goto(base + '/api/fixtures/state/account.signed_in');
          await page.getByRole('tab', { name: 'Payment methods' }).click();
          await expect(panel).toContainText(message);
          await expect(panel).toContainText('This list does not identify a default.');
          await expect(panel).toContainText('See each subscription for card changes.');
          await expect(panel).toContainText('Contact support to revoke a method.');
          await expect(panel.getByRole('button')).toHaveCount(0);
          await expect(panel).not.toContainText(/★|••••|null|undefined/u);
        await page.unroute('**/api/actions/account.paymentMethods');
        }
      });
    });
  });

  test('default preview supports button-click checkout to confirmed order with totals and shared header crawl (R-01, R-02, R-03, R-24)', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    // Managed preview crawl: verify internal links stay 200, no /limits or internal codes leak, and unknown route returns 404.
    const managedQueue = ['/'];
    const managedVisited = new Set<string>();
    while (managedQueue.length > 0 && managedVisited.size < 15) {
      const nextPath = managedQueue.shift()!;
      if (managedVisited.has(nextPath) || nextPath.startsWith('/api/')) continue;
      managedVisited.add(nextPath);
      const res = await page.goto(`${origin}${nextPath}`);
      expect(res?.status(), nextPath).toBe(200);
      await expect(page.locator('header')).toBeVisible();
      const bodyText = await page.locator('body').innerText();
      expect(bodyText, nextPath).not.toMatch(/\b(starter|host)_[a-z0-9_]+\b/u);
      const hrefs = await page.locator('a[href^="/"]').evaluateAll(links => links.map(a => a.getAttribute('href') ?? ''));
      for (const href of hrefs) {
        const clean = href.split('#')[0]!.split('?')[0]!;
        expect(clean, `unexpected /limits link from ${nextPath}`).not.toMatch(/^(\/pl)?\/limits$/u);
        if (clean.startsWith('/') && !managedVisited.has(clean) && !clean.startsWith('/api/') && clean !== '/admin') managedQueue.push(clean);
      }
    }
    expect((await page.goto(`${origin}/unknown-buyer-route-404`))?.status()).toBe(404);

    // Owned-client UI build & fixture host: verify StoreHeader crawl, button-click default checkout, and 320/1280 layout.
    await withOwnedPreview(async ownedOrigin => {
      const queue = ['/'];
      const visited = new Set<string>();
      while (queue.length > 0 && visited.size < 40) {
        const nextPath = queue.shift()!;
        if (visited.has(nextPath) || nextPath.startsWith('/api/')) continue;
        visited.add(nextPath);
        const res = await page.goto(`${ownedOrigin}${nextPath}`);
        expect(res?.status(), nextPath).toBe(200);
        await expect(page.locator('.store-header')).toBeVisible();
        await page.waitForLoadState('networkidle');
        const bodyText = await page.locator('body').innerText();
        expect(bodyText, nextPath).not.toMatch(/\b(starter|host)_[a-z0-9_]+\b/u);
        const hrefs = await page.locator('a[href^="/"]').evaluateAll(links => links.map(a => a.getAttribute('href') ?? ''));
        for (const href of hrefs) {
          const clean = href.split('#')[0]!.split('?')[0]!;
          expect(clean, `unexpected /limits link from ${nextPath}`).not.toMatch(/^(\/pl)?\/limits$/u);
          if (clean.startsWith('/') && !visited.has(clean) && !clean.startsWith('/api/')) queue.push(clean);
        }
      }
      expect(visited.has('/returns'), `visited: ${[...visited].join(', ')}`).toBe(true);

      await page.goto(`${ownedOrigin}/unknown-buyer-route-404`);
      await expect(page.locator('.store-header')).toBeVisible();
      await expect(page.locator('h1')).toHaveText('Page not found (404)');

      await page.goto(`${ownedOrigin}/cart`);
      await expect(page).toHaveTitle(/Cart/u);
      await page.goto(`${ownedOrigin}/account`);
      await expect(page).toHaveTitle(/Account/u);

      await page.goto(`${ownedOrigin}/build-your-box`);
      await expect(page).toHaveTitle(/Build your box/u);
      await page.locator('select[name="mode"]').selectOption('subscription');
      await expect(page.locator('[data-openlup-value="payable_total"]')).toBeVisible();
      await page.getByRole('button', { name: 'Save box to cart', exact: true }).click();
      await expect(page).toHaveURL(/\/cart/u);

      // R-08 (C.13): Configurator initializes in the saved cart's mode (subscription).
      await page.goto(`${ownedOrigin}/build-your-box`);
      await expect(page.locator('select[name="mode"]')).toHaveValue('subscription');
      await page.getByRole('button', { name: 'Save box to cart', exact: true }).click();
      await expect(page).toHaveURL(/\/cart/u);

      // R-09 & R-13: Cart blocks Proceed without recurring assent and shows next charge date + #subscriptions link.
      await expect(page.locator('[data-next-charge-date]')).toBeVisible();
      await expect(page.locator('a[href="/account#subscriptions"]')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('cart-sub-1280.png'), fullPage: true });
      await page.setViewportSize({ width: 320, height: 700 });
      await page.screenshot({ path: testInfo.outputPath('cart-sub-320.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator('[data-openlup-action="proceed_to_checkout"]').click();
      await expect(page.locator('[data-cart-consent-refusal]')).toBeVisible();
      await expect(page).toHaveURL(/\/cart/u);

      // R-08 (C.15): Expired validUntil triggers checkExpiry() in cart and configurator.
      let expiredStubsRemaining = 2;
      await page.route('**/api/actions/offer.validate', async route => {
        if (expiredStubsRemaining <= 0) {
          await route.fallback();
          return;
        }
        expiredStubsRemaining -= 1;
        const res = await route.fetch();
        const json = await res.json();
        if (json?.ok && json.value?.quoteView) {
          const soon = new Date(Date.now() + 700).toISOString();
          json.value.validUntil = soon;
          json.value.quoteView.validUntil = soon;
        }
        await route.fulfill({ response: res, json });
      });
      await page.reload();
      await expect(page.locator('[data-openlup-state="quote_expired"]')).toBeVisible({ timeout: 5_000 });
      await page.goto(`${ownedOrigin}/build-your-box`);
      await expect(page.locator('[data-openlup-action="refresh_quote"]')).toBeVisible({ timeout: 5_000 });
      await expect(page.locator('.notice[role="status"]')).toContainText(/expired/iu);
      await page.unroute('**/api/actions/offer.validate');
      await page.goto(`${ownedOrigin}/cart`);

      await page.locator('[data-openlup-field="terms_accepted"]').check();
      await expect(page.locator('[data-cart-consent-refusal]')).toHaveCount(0);
      await page.locator('[data-openlup-action="proceed_to_checkout"]').click();
      await expect(page).toHaveURL(/\/checkout/u);

      // R-09: Checkout never silently pre-checks termsAccepted from cart assent.
      const consentBox = page.locator('input[name="termsAccepted"]');
      await expect(consentBox).not.toBeChecked();

      await page.locator('input[name="email"]').fill('buyer@example.com');
      await page.locator('input[name="firstName"]').fill('Alex');
      await page.locator('input[name="lastName"]').fill('Rivera');
      await page.locator('input[name="phone"]').fill('+1 555 010 2020');
      await page.locator('input[name="line1"]').fill('742 Evergreen Terrace');
      await page.locator('input[name="city"]').fill('Portland');
      if (await page.locator('input[name="subdivisionCode"]').count() > 0) {
        await page.locator('input[name="subdivisionCode"]').fill('OR');
      }
      await page.locator('input[name="postalCode"]').fill('97205');
      // R-09 race fix: immediately clicking termsAccepted after the last address field must not lose the click to blur/quote refresh.
      await consentBox.check();

      await expect(page.locator('[data-openlup-value="payable_total"]')).toBeVisible();
      await expect(page.locator('[data-next-charge-date]')).toBeVisible();
      await expect(page.locator('a[href="/account#subscriptions"]')).toBeVisible();
      await expect(consentBox).toBeChecked();
      await expect(page.locator('label.consent')).toContainText(/authorize recurring renewal charges/iu);
      await expect(page.locator('[data-rosca-disclosure-text]')).toContainText(/every\s+\d+\s+days/iu);
      await expect(page.locator('[data-openlup-action="place_order"]')).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath('checkout-sub-1280.png'), fullPage: true });
      await page.setViewportSize({ width: 320, height: 700 });
      await page.screenshot({ path: testInfo.outputPath('checkout-sub-320.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 800 });

      const expectedQuoteText = (await page.locator('[data-openlup-value="payable_total"]').innerText()).trim();
      const quotedAmount = expectedQuoteText.match(/[A-Z]{3}\s*[0-9.,]+|[0-9.,]+\s*[A-Z]{3}/u)?.[0] ?? '';
      expect(quotedAmount.length).toBeGreaterThan(0);

      // R2C-UI-01: Editing address and clicking termsAccepted while a higher-total re-quote Q2 loads discards Q1 assent.
      let resolveDelayedQuote!: () => void;
      const delayedGate = new Promise<void>(resolve => { resolveDelayedQuote = resolve; });
      let interceptNextValidate = true;
      await page.route('**/api/actions/offer.validate', async route => {
        if (!interceptNextValidate) {
          await route.fallback();
          return;
        }
        interceptNextValidate = false;
        const res = await route.fetch();
        const json = await res.json();
        await delayedGate;
        if (json.ok) {
          const { cart, locale, subdivisionCode } = route.request().postDataJSON();
          const revised = await fixtureQuote(config, cart, Date.parse(json.value.quote.taxEvidence.taxDate), 500,
            undefined, { locale, hasSubdivision: Boolean(subdivisionCode) });
          if (!revised.ok) throw new Error(revised.code);
          Object.assign(json.value, revised.value);
        }
        await route.fulfill({ response: res, json });
      });
      await page.locator('input[name="city"]').fill('Seattle');
      await page.locator('input[name="city"]').blur();
      await expect(page.getByText('Checking your total…')).toBeVisible();
      await consentBox.check();
      resolveDelayedQuote();
      await expect(page.locator('[data-openlup-value="payable_total"]')).not.toContainText(quotedAmount, { timeout: 5_000 });
      await expect(consentBox).not.toBeChecked();
      await expect(page.locator('[data-openlup-action="place_order"]')).toBeDisabled();
      await page.unroute('**/api/actions/offer.validate');
      await page.locator('input[name="city"]').fill('Portland');
      await page.locator('input[name="city"]').blur();
      await expect(page.locator('[data-openlup-value="payable_total"]')).toContainText(quotedAmount, { timeout: 5_000 });
      await consentBox.check();
      await expect(page.locator('[data-openlup-action="place_order"]')).toBeEnabled();

      await page.locator('[data-openlup-action="place_order"]').click();
      await expect(page.locator('[data-openlup-action="continue_payment"]')).toBeVisible();
      await page.locator('[data-openlup-action="continue_payment"]').click();
      await expect(page).toHaveURL(/\/account\/complete-payment/u);

      await expect(page.locator('[data-order-total]')).toBeVisible();
      await expect(page.locator('[data-order-total-unavailable]')).toHaveCount(0);
      expect(await page.locator('[data-order-total]').innerText()).toContain(quotedAmount.replace(/\s+/gu, ' ').split(' ').pop()!);
      await expect(page.locator('[data-order-next-charge]')).toBeVisible();
      const detailsText = await page.locator('[data-payment-details]').innerText();
      expect(detailsText.toLowerCase()).not.toContain('dispatched');
      const orderRefText = (await page.locator('[data-order-ref]').innerText()).trim();
      expect(orderRefText.length).toBeLessThan(24);
      await expect(page.getByRole('button', { name: 'New attempt', exact: true })).toHaveCount(1);

      await page.screenshot({ path: testInfo.outputPath('payment-1280.png'), fullPage: true });
      await page.setViewportSize({ width: 320, height: 700 });
      await page.screenshot({ path: testInfo.outputPath('payment-320.png'), fullPage: true });

      await page.locator('[data-starter-sandbox-outcome="captured"]').click();
      await expect(page.locator('h1')).toHaveText('Order confirmed');
      await expect(page.locator('[data-order-total]')).toBeVisible();
      await expect(page.locator('[data-order-total-unavailable]')).toHaveCount(0);

      await page.screenshot({ path: testInfo.outputPath('confirmed-320.png'), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.screenshot({ path: testInfo.outputPath('confirmed-1280.png'), fullPage: true });
    });
  });
});

test('account cart compares, checks the revision, quotes on load and clears the tab on sign-out elsewhere', async ({ page, context }) => {
  const guest = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] };
  const recurring = { ...guest, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
    lines: [{ sku: config.offer.products[0]!.sku, quantity: 2 }] };
  const key = 'neutral-store:cart:v1:' + config.id;
  const scope = 'a'.repeat(64);
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  let revision = randomUUID();
  let cart = recurring;
  const barrier: { delay?: Promise<void> } = {};
  let writes = 0;
  await context.route('**/api/config', route => route.fulfill({ json: { config, accountCart: true } }));
  await context.route('**/api/actions/auth.signOut', route => route.fulfill({ json: { ok: true, value: { signedOut: true } } }));
  await context.route('**/api/actions/account.cart', async route => {
    const input = route.request().postDataJSON();
    if (input.action === 'save') {
      writes++;
      expect(input).toEqual({ action: 'save', scope, revision, cart: writes === 1 ? guest : recurring });
      revision = randomUUID();
      if (writes === 1) return route.fulfill({ status: 409, json: { ok: false, code: 'starter_cart_conflict' } });
    }
    await barrier.delay;
    return route.fulfill({ json: { ok: true, value: { scope, sessionExpiresAt: expiresAt, revision, saved: { cart, expiresAt } } } });
  });
  const quotes: unknown[] = [];
  await page.route('**/api/actions/offer.validate', async route => {
    const requested = route.request().postDataJSON().cart;
    quotes.push(requested);
    await route.fulfill({ json: await fixtureQuote(config, requested, Date.now(), 500) });
  });
  await page.goto(origin);
  await page.evaluate(({ key, guest }) => localStorage.setItem(key, JSON.stringify(guest)), { key, guest });
  await page.goto(origin + '/cart');
  const panel = page.locator('[data-account-cart]');
  const compare = panel.getByRole('button', { name: 'Review account cart' });
  const load = panel.getByRole('button', { name: 'Replace this tab’s cart' });
  const save = panel.getByRole('button', { name: 'Replace account cart' });
  const quantity = page.locator('.cart-row input');
  await compare.click();
  await expect(panel).toContainText('Subscription');
  await expect(quantity).toHaveValue('1');
  expect(writes).toBe(0);
  await save.click();
  await expect(panel).toContainText('Review it again');
  await expect(save).toHaveCount(0);
  await compare.click();
  await expect(load).toBeVisible();
  revision = randomUUID();
  await load.click();
  await expect(panel).toContainText('Review it again');
  await expect(quantity).toHaveValue('1');
  await compare.click();
  await load.click();
  await expect(quantity).toHaveValue('2');
  await expect.poll(() => quotes.at(-1)).toEqual(recurring);
  const updated = await fixtureQuote(config, recurring, Date.now(), 500);
  if (!updated.ok) throw new Error(updated.code);
  await expect(page.locator('.summary dd').last()).toHaveText(
    new Intl.NumberFormat('en', { style: 'currency', currency: config.market.currency }).format(updated.value.totalMinor / 100));
  await compare.click();
  await save.click();
  await expect(panel).toContainText('Cart saved.');
  expect(writes).toBe(2);
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), key)).toEqual(guest);
  const other = await context.newPage();
  // A new document after the feature was disabled must still invalidate older tabs.
  await other.route('**/api/config', route => route.fulfill({ json: { config } }));
  // A signed-out page has no sign-out form. An unanswered account read keeps it.
  await other.route('**/api/actions/account.read', route => route.fulfill({ status: 503, json: { ok: false, code: 'account_unavailable' } }));
  await other.goto(origin + '/account');
  await other.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(quantity).toHaveValue('1');
  cart = { ...recurring, lines: [{ sku: 'retired-sku', quantity: 1 }] };
  await compare.click();
  await load.click();
  await expect(page.locator('.cart-row')).toContainText('retired-sku');
  await expect(page.locator('.validation')).toBeVisible();
  await compare.click();
  await expect(load).toBeVisible();
  let finish!: () => void;
  barrier.delay = new Promise(resolve => { finish = resolve; });
  const pending = page.waitForRequest('**/api/actions/account.cart');
  await load.click();
  await pending;
  await other.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('.cart-row')).not.toContainText('retired-sku');
  const finished = page.waitForResponse('**/api/actions/account.cart');
  finish();
  await finished;
  await expect(page.locator('.cart-row')).not.toContainText('retired-sku');
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), key)).toEqual(guest);

  // With the feature enabled in both tabs, invalidate a first read before it establishes a scope.
  await other.unroute('**/api/config');
  await other.reload();
  barrier.delay = new Promise(resolve => { finish = resolve; });
  const reading = page.waitForRequest('**/api/actions/account.cart');
  await compare.click();
  await reading;
  await other.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(compare).toBeEnabled();
  const stale = page.waitForResponse('**/api/actions/account.cart');
  finish();
  await (await stale).finished();
  await expect(load).toHaveCount(0);
});

for (const [mode, handoff, guestQuote] of [
  ['one_time', 'accepted'], ['subscription', 'accepted'], ['subscription', 'unverified'], ['subscription', 'absent'],
  ['subscription', 'accepted', 'before'], ['subscription', 'accepted', 'after'],
] as const) {
  const timing = guestQuote ? ` and guest quote ${guestQuote} resume` : '';
  test(`account cart reload after a lost ${mode} response with ${handoff} card handoff${timing}`, async ({ page }) => {
    const cart = { schemaVersion: 1, configuration: config.id, mode,
      cadenceDays: mode === 'subscription' ? config.offer.defaultCadenceDays : null,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] };
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    const value = { scope: 'a'.repeat(64), sessionExpiresAt: expiresAt, revision: randomUUID(), saved: { cart, expiresAt } };
    await page.route('**/api/config', route => route.fulfill({ json: { config, accountCart: true } }));
    await page.route('**/api/actions/account.cart', route => route.fulfill({ json: { ok: true, value } }));
    // Stage an embedded payment without following the scenario's selection URL.
    const staged = await page.request.get(origin + '/api/fixtures/scenario/client_action_pending_reload_return', { maxRedirects: 0 });
    expect(staged.status()).toBe(303);
    const guestKey = 'neutral-store:cart:v1:' + config.id;
    const guest = { ...cart, lines: [{ sku: cart.lines[0]!.sku, quantity: 2 }] };
    if (guestQuote) {
      await page.goto(origin);
      await page.evaluate(({ guestKey, guest }) => localStorage.setItem(guestKey, JSON.stringify(guest)), { guestKey, guest });
    }
    await page.goto(origin + '/cart');
    await page.getByRole('button', { name: 'Review account cart' }).click();
    await page.getByRole('button', { name: 'Replace this tab’s cart' }).click();
    await page.locator('[data-openlup-action="proceed_to_checkout"]').click();
    const subject = await page.locator('[name="email"]').inputValue();
    if (mode === 'subscription') await expect(page.locator('[data-rosca-disclosure]')).toBeVisible();
    await page.locator('[data-openlup-field="terms_accepted"]').check();
    const keys: string[] = [];
    let original!: { orderRef: string; total: { currency: string; amountMinor: number };
      paymentHandoff: { attemptRef: string; clientSecret: string } };
    await page.route('**/api/actions/checkout.create', async route => {
      keys.push(route.request().headers()['idempotency-key']!);
      const input = route.request().postDataJSON();
      expect(input).toMatchObject({ cart, termsAccepted: true });
      const created = await (await route.fetch()).json();
      expect(created).toMatchObject({ ok: true, value: { status: 'pending_payment', total: input.expectedTotal,
        paymentHandoff: { kind: 'client-confirmed', attemptRef: expect.any(String), clientSecret: expect.any(String) } } });
      original ??= created.value;
      await route.abort();
    });
    const panel = page.locator('[data-checkout-continuation]');
    const resume = panel.locator('[data-openlup-action="continue_payment"]');
    await page.locator('[data-openlup-action="place_order"]').click();
    await expect(panel).toBeVisible();
    const creates = keys.length;
    expect(new Set(keys).size).toBe(1);
    await page.unroute('**/api/config');
    const cardRequests = await bindOfflineCardElement(page);
    await page.route('**/api/payment-element.js', route => route.fulfill({
      contentType: 'text/javascript', body: `export { paymentElement } from ${JSON.stringify(offlineCardModule)};`,
    }));
    let resumes = 0;
    await page.route('**/api/actions/checkout.continuation', async route => {
      resumes++;
      expect(route.request().headers()['idempotency-key']).toBe(keys[0]);
      const response = await route.fetch();
      const answer = await response.json();
      expect(answer).toMatchObject({ ok: true, replayed: true, value: original });
      // The host attests the original review with the payment form. Preserve the fixture's order, attempt and frozen amount.
      expect(answer.value.paymentHandoff).toEqual(original.paymentHandoff);
      expect(answer.value.originalReviewAccepted).toBe(true);
      if (handoff !== 'accepted') delete answer.value.originalReviewAccepted;
      if (handoff === 'absent') delete answer.value.paymentHandoff;
      await route.fulfill({ response, json: answer });
    });
    const disclosure = page.locator('[data-rosca-disclosure]');
    const quote = page.locator('[data-checkout-quote-summary]');
    const consent = page.locator('[data-openlup-field="terms_accepted"]');
    let releaseQuote!: () => void;
    if (guestQuote) {
      const delayed = new Promise<void>(resolve => { releaseQuote = resolve; });
      const validate = '**/api/actions/offer.validate';
      await page.route(validate, async route => {
        if (guestQuote === 'after') await delayed;
        await route.continue();
      });
      const requested = page.waitForRequest(validate);
      await page.reload();
      expect((await requested).postDataJSON().cart).toEqual(guest);
      await expect(consent).not.toBeChecked();
      if (guestQuote === 'before') {
        await expect(disclosure).toBeVisible();
        await expect(quote).toBeVisible();
      } else await expect(disclosure).toBeHidden();
    } else if (mode === 'subscription' && handoff === 'accepted') {
      let release!: () => void;
      const delayed = new Promise<void>(resolve => { release = resolve; });
      const catalogue = '**/api/actions/storefront.catalogue';
      await page.route(catalogue, async route => { await delayed; await route.continue(); });
      const requested = page.waitForRequest(catalogue);
      await page.reload();
      await requested;
      expect(await resume.isVisible()).toBe(false);
      release();
    } else await page.reload();
    await expect(resume).toBeVisible();
    await expect(page.locator('[data-openlup-action="place_order"]')).toHaveCount(guestQuote ? 1 : 0);
    expect(resumes).toBe(0);
    await resume.click();
    const { orderRef, paymentHandoff, total } = original;
    if (handoff === 'accepted') {
      await expect(page.locator('[data-stub-card-element="mounted"]')).toBeVisible();
      if (guestQuote) {
        releaseQuote();
        // Wait for the guest review to finish even when its response arrives after the original card.
        await expect(disclosure.locator('[data-rosca-disclosure-text]')).toBeAttached();
        await expect(page.locator('form.action-form').filter({ has: consent })).toBeHidden();
        await expect(disclosure).toBeHidden();
        await expect(quote).toBeHidden();
        await expect(consent).not.toBeChecked();
        expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), guestKey)).toEqual(guest);
      }
      const amount = new Intl.NumberFormat('en', { style: 'currency', currency: total.currency, currencyDisplay: 'code' });
      await expect(page.locator('[data-card-payment-total]')).toContainText(amount.format(total.amountMinor / 100));
      const read = page.waitForRequest('**/api/actions/checkout.read');
      await page.locator('[data-payment-element-confirm]').click();
      expect((await read).postDataJSON().orderRef).toBe(orderRef);
      await expect(page.locator('[data-openlup-state="awaiting_authority"]')).toBeVisible();
      if (guestQuote) {
        await expect(disclosure).toBeHidden();
        await expect(quote).toBeHidden();
        await expect(consent).toBeHidden();
      }
      const key = `neutral-store:card-return:v1:${config.id}:${orderRef}`;
      expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), key)).toEqual([paymentHandoff.attemptRef]);
    } else {
      await expect(panel.locator('[data-order-ref]')).toHaveText(orderRef);
      await expect(panel.locator('a[href="/account/complete-payment"]')).toBeVisible();
      await expect(page.locator('[data-payment-element-confirm]')).toHaveCount(0);
    }
    expect(await page.evaluate(payload => JSON.stringify([localStorage, sessionStorage]).includes(payload),
      paymentHandoff.clientSecret)).toBe(false);
    expect(cardRequests()).toBe(handoff === 'accepted' ? 1 : 0);
    expect(resumes).toBe(1);
    expect(keys).toHaveLength(creates);
    const ledger = await page.request.get(origin + '/api/fixtures/observer?subject=' + encodeURIComponent(subject));
    expect((await ledger.json()).value).toEqual({ orders: 1, payableOrders: 1, holds: 1, attempts: 1, captures: 0 });
  });
}

test('account cart invalidation in another tab preserves an unrelated guest checkout', async ({ page, context }) => {
  await context.route('**/api/config', route => route.fulfill({ json: { config, accountCart: true } }));
  await page.goto(origin + '/api/fixtures/state/cart.disclosures_and_consent');
  await page.locator('[data-openlup-action="proceed_to_checkout"]').click();
  const city = page.locator('[name="city"]');
  await city.fill('Portland');
  await city.blur();
  await expect(page.locator('[data-rosca-disclosure]')).toBeVisible();
  const terms = page.locator('[data-openlup-field="terms_accepted"]');
  await terms.check();
  const other = await context.newPage();
  await other.route('**/api/actions/auth.verify', route => route.fulfill({ status: 400, json: { ok: false, code: 'starter_input_invalid' } }));
  await other.goto(origin + '/auth/sign-in');
  await other.getByLabel(copy.en.otp).fill('invalid');
  await page.evaluate(() => window.addEventListener('openlup:cart-session-changed', () => { document.body.dataset.invalidated = 'yes'; }));
  await other.getByRole('button', { name: 'Verify code' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-invalidated', 'yes');
  await expect(city).toHaveValue('Portland');
  await expect(terms).toBeChecked();
});

test('Wave 0 & Wave 1 capabilities, 6-digit OTP session, paginated order history, orderDetail, and paymentMethods work end-to-end', async ({ page }) => {
  await page.goto(origin + '/api/fixtures/state/account.signed_in');
  const cfgRes = await page.request.get(origin + '/api/config');
  expect(cfgRes.ok()).toBe(true);
  const cfgBody = await cfgRes.json();
  expect(cfgBody.capabilities?.account?.paymentMethods).toBe(true);
  expect(cfgBody.capabilities?.account?.deliveryAlignment).toBe(true);
  expect(typeof cfgBody.capabilities?.auth?.customerOtp).toBe('boolean');
  expect(Array.isArray(cfgBody.capabilities?.auth?.socialProviders)).toBe(true);

  const reqHeaders = { Origin: origin, 'X-Starter-Request': '1', 'Content-Type': 'application/json' };
  const otpReq = await page.request.post(origin + '/api/auth/customer/otp/request', {
    headers: reqHeaders,
    data: { email: 'buyer@example.test', locale: 'en' },
  });
  expect(otpReq.status()).toBe(202);
  const obsRes = await page.request.get(origin + '/api/fixtures/observer', { params: { subject: 'buyer@example.test' } });
  expect(obsRes.ok()).toBe(true);
  const otps = ((await obsRes.json()).value?.deliveredOtps ?? []) as { kind: string; code: string }[];
  const lastCustomerOtp = [...otps].reverse().find(o => o.kind === 'customer');
  expect(lastCustomerOtp?.code).toMatch(/^\d{6}$/u);

  const otpVerify = await page.request.post(origin + '/api/auth/customer/otp/verify', {
    headers: reqHeaders,
    data: { email: 'buyer@example.test', code: lastCustomerOtp!.code },
  });
  expect(otpVerify.ok()).toBe(true);

  let keySeq = 0;
  const opCall = (operation: string, input: Record<string, unknown> = {}) =>
    page.request.post(`${origin}/api/actions/${operation}`, {
      headers: { ...reqHeaders, 'Idempotency-Key': `pw-round1-key-00000${++keySeq}` },
      data: input,
    });

  const ordersRes = await opCall('account.orders', { limit: 1 });
  expect(ordersRes.ok()).toBe(true);
  const ordersJson = await ordersRes.json();
  expect(ordersJson.value.orders.length).toBe(1);
  expect(ordersJson.value.nextCursor).toBeTruthy();

  const detailRes = await opCall('account.orderDetail', { orderRef: ordersJson.value.orders[0].orderRef, locale: 'en' });
  expect(detailRes.ok()).toBe(true);
  const detailJson = await detailRes.json();
  expect(detailJson.value.order.lines.length).toBeGreaterThan(0);

  const pmRes = await opCall('account.paymentMethods', { locale: 'en' });
  expect(pmRes.ok()).toBe(true);
  const pmJson = await pmRes.json();
  expect(Array.isArray(pmJson.value.methods)).toBe(true);
  expect(pmJson.value.methods.some((m: { last4: string }) => m.last4 === '4242')).toBe(true);

  const lockoutEmail = 'lockout-check@example.test';
  const lockoutReq = await page.request.post(origin + '/api/auth/customer/otp/request', {
    headers: reqHeaders,
    data: { email: lockoutEmail, locale: 'en' },
  });
  expect(lockoutReq.status()).toBe(202);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const wrong = await page.request.post(origin + '/api/auth/customer/otp/verify', {
      headers: reqHeaders,
      data: { email: lockoutEmail, code: '000000' },
    });
    const wrongBody = await wrong.json();
    expect(wrong.status()).toBe(attempt < 5 ? 401 : 429);
    expect(wrongBody.code).toBe(attempt < 5 ? 'otp_invalid_or_expired' : 'otp_locked');
    expect(wrongBody.remainingAttempts).toBe(5 - attempt);
  }

  const unknownOauth = await page.request.get(origin + '/api/auth/oauth/unknown-provider/callback?code=x&state=y');
  expect(unknownOauth.status()).toBe(404);
  expect((await unknownOauth.json()).code).toBe('oauth_provider_unknown');
});

test('a package below the edit minimum can grow, and review waits for the minimum', async ({ page }) => {
  const state = await editorComponent(page);
  state.sub.lines = [{ ...state.sub.lines[0]!, qty: 1 }];
  await page.goto(origin + routes.classicEdit.en + '?subscription=' + fixtureId(90));
  await expect(page.getByTestId('minimum-banner')).toBeVisible();
  await page.getByRole('button', { name: 'Increase quantity: Item 1', exact: true }).click();
  await expect(page.locator(`[data-testid="editor-line-${fixtureId(1)}"] output`)).toHaveText('2');
  await expect(page.getByTestId('minimum-banner')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review changes', exact: true })).toBeDisabled();
});

test('a slow workspace says that it is loading', async ({ page }) => {
  await page.goto(origin + '/api/fixtures/state/browse.default');
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/assets/mount-*.js', async route => { await held; await route.continue(); });
  await page.goto(origin + '/admin');
  const root = page.getByTestId('admin-workspace-root');
  await expect(root).toHaveText('Loading…');
  let answer = () => {};
  const read = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/actions/operator.workspaceMetadata', async route => { await read; await route.continue(); });
  release();
  await expect(page.getByTestId('admin-workspace-loading')).toBeVisible();
  answer();
  await expect(page.getByTestId('operator-otp-auth')).toBeVisible();
  await expect(root).not.toContainText('Loading…');
});

test('a workspace that does not load shows one message and no operator tools', async ({ page }) => {
  await page.goto(origin + '/api/fixtures/state/browse.default');
  const chunk = /\/assets\/mount-[^/]+\.js$/u;
  await page.route(chunk, route => route.abort());
  await page.goto(origin + '/admin');
  await expect(page.getByRole('alert')).toContainText('Could not load the operator workspace');
  await expect(page.locator('#orders, #product-draft, #operator-sign-in:visible')).toHaveCount(0);
  await page.unroute(chunk);
  await page.getByRole('button', { name: 'Reload the page' }).click();
  await expect(page.getByTestId('operator-otp-auth')).toBeVisible();
});

test('the account explains sign-in without a session and leads each order to its details with one', async ({ page }) => {
  await page.goto(origin + '/api/fixtures/state/browse.default');
  await page.goto(origin + '/account');
  const signedOut = page.locator('[data-account-signed-out]');
  await expect(signedOut).toContainText('Sign in with the e-mail address of your order');
  await expect(signedOut.getByRole('link')).toHaveText(['Sign in', 'Contact support']);
  await expect(page.locator('main form, main .refusal')).toHaveCount(0);
  await page.goto(origin + '/api/fixtures/state/account.signed_in');
  await page.goto(origin + '/account');
  const detail = page.locator('[data-order-detail]').first();
  await expect(detail).toHaveText('Order details and delivery');
  await expect(signedOut).toHaveCount(0);
  const position = (selector: string) => page.locator(selector).first().evaluate(node => node.getBoundingClientRect().top);
  expect(await position('[data-order]')).toBeLessThan(await position('[data-care-state]'));
  await detail.click();
  await expect(page).toHaveURL(/\/account\?order=/u);
});

test('Admin metadata errors allow a recheck, and customer sign-in cannot unlock admin', async ({ page }) => {
  await page.goto(origin + '/api/fixtures/state/account.signed_in');
  await stubFirst(page, '**/api/actions/operator.workspaceMetadata', route => route.fulfill({
    status: 503, json: { ok: false, code: 'operator_metadata_unavailable' },
  }));
  await page.route('**/api/config', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.capabilities.auth.operatorOtp = false;
    data.capabilities.auth.socialProviders = [{ id: 'customer', label: 'Customer login', kind: 'oidc', flow: 'pkce' }];
    await route.fulfill({ response, json: data });
  });
  await page.goto(origin + '/admin');
  await expect(page.getByRole('alert')).toContainText('Could not load the operator workspace');
  await expect(page.getByTestId('operator-otp-auth')).toHaveCount(0);
  await page.getByRole('button', { name: 'Try again' }).click();
  const gate = page.getByTestId('operator-otp-auth');
  await expect(gate).toContainText('This store sends no 6-digit codes');
  await expect(gate.locator('a, form')).toHaveCount(0);
  await expect(page.getByTestId('admin-workspace-shell')).toHaveCount(0);
  await expect(page.locator('#orders, #product-draft, #prices')).toHaveCount(0);
  // A redeemed token opens the session, so the workspace asks for its metadata again.
  await page.route('**/api/actions/auth.operator', route => route.fulfill({ json: { ok: true, value: { expiresAt: new Date(Date.now() + 600_000).toISOString() } } }));
  const again = page.waitForRequest('**/api/actions/operator.workspaceMetadata');
  await page.getByLabel('Token from the private demonstration mailbox', { exact: true }).fill('x'.repeat(43));
  await page.getByRole('button', { name: 'Sign in as operator', exact: true }).click();
  await again;
});

test('Admin OMS & Operations Portal loads lazily, completes 6-digit operator OTP, manages orders/notes/customers/dunning/staff and P1 tabs', async ({ page }) => {
  await page.goto(origin + '/api/fixtures/state/browse.default');
  await page.goto(origin + '/admin');
  await expect(page.getByTestId('admin-workspace-root')).toBeVisible();
  const authGate = page.getByTestId('operator-otp-auth');
  await expect(authGate).toBeVisible();

  const sendCodeButton = authGate.locator('form').first().locator('button[type="submit"]');
  await authGate.locator('input[type="email"]').fill('admin@example.test');
  await stubFirst(page, '**/api/auth/operator/otp/request', route => route.fulfill({ json: { ok: true } }));
  await authGate.getByRole('button', { name: 'Send 6-digit operator code' }).click();
  await expect(authGate.getByRole('status')).toContainText('starter_response_invalid');
  await expect(authGate.locator('input[inputmode="numeric"]')).toHaveCount(0);
  await expect(sendCodeButton).toBeEnabled();
  await expect(sendCodeButton).toHaveText('Send 6-digit operator code');
  await authGate.getByRole('button', { name: 'Send 6-digit operator code' }).click();
  await expect(authGate.locator('input[inputmode="numeric"]')).toBeVisible();
  await expect(sendCodeButton).toBeDisabled();
  await expect(sendCodeButton).toHaveText(/Send a new code in (?:5[89]|60)s/u);

  const obsRes = await page.request.get(origin + '/api/fixtures/observer', { params: { subject: 'admin@example.test' } });
  expect(obsRes.ok()).toBe(true);
  const otps = ((await obsRes.json()).value?.deliveredOtps ?? []) as { kind: string; code: string }[];
  const lastOpOtp = [...otps].reverse().find(o => o.kind === 'operator');
  expect(lastOpOtp?.code).toMatch(/^\d{6}$/u);

  await authGate.locator('input[inputmode="numeric"]').fill(lastOpOtp!.code);
  await authGate.getByRole('button', { name: 'Verify operator code' }).click();

  await expect(page.getByTestId('admin-workspace-shell')).toBeVisible();
  await expect(page.getByTestId('oms-orders-table')).toContainText('OL-1001');
  await expect(page.getByTestId('oms-orders-table')).toContainText('OL-1002');

  const orders = page.getByTestId('oms-orders-view');
  const summary = orders.getByTestId('oms-summary-strip');
  const listPath = '**/api/actions/operator.omsListOrders';
  await stubFirst(page, listPath, async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.value.totalCount = 51;
    await route.fulfill({ response, json });
  });
  await orders.getByRole('button', { name: 'Filter' }).click();
  await expect(summary).toContainText('Matching orders · 51. Page 1');
  await stubFirst(page, listPath, route => route.fulfill({ json: { ok: false, code: 'starter_response_invalid' } }));
  await orders.getByRole('button', { name: 'Next' }).click();
  await expect(orders.getByRole('status')).toContainText('starter_response_invalid');
  await expect(summary).toHaveCount(0);
  await expect(orders.locator('tbody tr')).toHaveCount(0);
  await expect(orders.getByRole('button', { name: 'Next' })).toBeDisabled();
  await orders.getByRole('button', { name: 'Retry' }).click();
  await expect(summary).toContainText('Page 2');
  await orders.getByRole('button', { name: 'Previous' }).click();
  await expect(summary).toContainText('Matching orders · 2. Page 1');
  const search = orders.getByRole('searchbox');
  await stubFirst(page, listPath, route => route.fulfill({ json: { ok: false, code: 'starter_response_invalid' } }));
  await search.fill('OL-1001');
  await expect(orders.getByRole('status')).toContainText('starter_response_invalid');
  await expect(summary).toHaveCount(0);
  await expect(orders.locator('tbody tr')).toHaveCount(0);
  await search.clear();
  await expect(summary).toContainText('Matching orders · 2. Page 1');

  // The fixture has no financial binding. Supply the wire replies here. PostgreSQL proves the effects.
  const commands: Request[] = [];
  await page.route('**/api/actions/operator.externalRefund', async route => {
    commands.push(route.request());
    if (commands.length === 1) return route.abort();
    await route.fulfill({ json: { ok: true, replayed: true, value: {
      contractVersion: 'commerce.v0', orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', status: 'refunded', replayed: true,
    } } });
  });
  let answerCancellation!: () => void;
  const cancellationReply = new Promise<void>(resolve => { answerCancellation = resolve; });
  await page.route('**/api/actions/operator.cancelUnpaid', async route => {
    await cancellationReply;
    commands.push(route.request());
    await route.fulfill({ json: { ok: false, code: 'starter_order_transition_conflict' } });
  });

  const openOrder1 = page.getByTestId('oms-open-order-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
  await openOrder1.click();
  const drawer = page.getByTestId('oms-order-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('role', 'dialog');
  await expect(drawer).toHaveAttribute('aria-modal', 'true');
  await page.keyboard.press('Tab');
  expect(await drawer.evaluate(node => node.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(openOrder1).toBeFocused();

  await openOrder1.click();
  await expect(drawer).toBeVisible();
  await drawer.getByTestId('oms-note-form').locator('input[type="text"]').fill('Confirmed courier pickup');
  await drawer.getByTestId('oms-note-form').getByRole('button', { name: 'Save note' }).click();
  await expect(drawer.getByTestId('oms-timeline')).toContainText('Internal: Confirmed courier pickup');
  const refundForm = drawer.getByTestId('refund-form');
  await expect(refundForm.getByTestId('refund-amount')).toBeVisible();
  const refundAmount = (await refundForm.getByTestId('refund-amount').locator('strong').innerText()).trim();
  const sendRefund = refundForm.getByRole('button', { name: 'Refund', exact: true });
  await expect(sendRefund).toBeDisabled();
  // An ordinary order with sales tax is refunded only as a whole. A part names the reviewed procedure before any confirmation.
  await stubFirst(page, '**/api/actions/operator.refundPreview', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.value.wholeOnly = true;
    await route.fulfill({ response, json });
  });
  const scope = (name: string) => refundForm.getByRole('radio', { name });
  await scope('Selected items').check();
  await scope('Everything that is left').check();
  await expect(refundForm.getByTestId('refund-amount')).toBeVisible();
  await scope('Selected items').check();
  await expect(refundForm).toContainText('A part needs the reviewed procedure');
  await expect(refundForm.getByRole('combobox')).toHaveCount(0);
  await expect(sendRefund).toBeDisabled();
  await scope('Everything that is left').check();
  await expect(refundForm.getByTestId('refund-amount')).toBeVisible();
  await refundForm.getByRole('textbox', { name: 'Reason' }).fill('Damaged in transit');
  await refundForm.getByRole('checkbox', { name: 'I confirm the refund of ' + refundAmount }).check();
  const refundKeys: (string | undefined)[] = [];
  await page.route('**/api/actions/operator.refundOrder', async route => {
    refundKeys.push(route.request().headers()['idempotency-key']);
    if (refundKeys.length === 1) return route.abort();
    const { orderRef, amountMinor } = route.request().postDataJSON() as { orderRef: string; amountMinor: number };
    await route.fulfill({ json: { ok: true, value: { orderId: orderRef, status: 'settled', amountMinor, currency: 'EUR' } } });
  });
  // After the refund the store first reports a waiting tax correction, then an order that needs the reviewed procedure.
  await sendRefund.click();
  await expect(refundForm.getByTestId('refund-status')).toContainText('will not be sent twice');
  await stubFirst(page, '**/api/actions/operator.refundPreview', async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.value, { blocked: 'tax_correction', offer: null });
    await route.fulfill({ response, json });
  });
  await refundForm.getByRole('button', { name: 'Repeat the same request' }).click();
  await expect(refundForm).toHaveAttribute('data-refund-blocked', 'tax_correction');
  await expect(refundForm.getByTestId('refund-status')).toContainText('Refund completed');
  await expect(refundForm).toContainText('Do not refund the amount again');
  await stubFirst(page, '**/api/actions/operator.refundPreview', async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.value, { blocked: 'tax_items', offer: null });
    await route.fulfill({ response, json });
  });
  await stubFirst(page, '**/api/actions/operator.refundCheck', route => route.fulfill({ json: { ok: true,
    value: { orderId: route.request().postDataJSON().orderRef, status: 'settled', tax: 'pending' } } }));
  await refundForm.getByRole('button', { name: 'Check the outcome' }).click();
  await expect(refundForm).toHaveAttribute('data-refund-blocked', 'tax_items');
  await expect(refundForm.getByTestId('refund-status')).toContainText('Refund completed. The tax is still waiting. This check sent no money');
  await expect(refundForm).toContainText('reconcileStripeOrderRefund');
  await expect(refundForm.getByRole('button')).toHaveCount(0);
  expect(refundKeys).toHaveLength(2);
  expect(refundKeys[0]).toBeTruthy();
  expect(refundKeys[1]).toBe(refundKeys[0]);
  const evidence = drawer.getByTestId('oms-evidence');
  await expect(evidence).toContainText('PAIR · set #1 — 1 × A — Every 28 days');
  await expect(evidence).toContainText('PAIR · set #1 — 1 × B — Every 28 days');
  await expect(evidence).toContainText('1 × A — This order only');
  await expect(evidence).toContainText('Subscription · active');
  await expect(evidence).toContainText('Next cycle');
  await expect(evidence).toContainText('Order cycle');
  await expect(evidence).not.toContainText('Renewal');
  await expect(evidence).toContainText('Payment event · captured');
  await expect(evidence).toContainText('Order line totals');
  await expect(evidence.getByTestId('oms-line-totals')).toContainText(await orders.locator('tbody tr').first().locator('td').nth(4).innerText());
  await expect(evidence.getByRole('link', { name: 'Invoice and payment recovery' }))
    .toHaveAttribute('href', '?orderTools=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1#orders');
  const otherBuyer = { customerId: randomUUID(), email: 'other@example.test', subscriptionCount: 0, orderCount: 0 };
  await stubFirst(page, '**/api/actions/operator.customersList', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.value.customers.push({ ...json.value.customers[0], ...otherBuyer });
    json.value.totalCount++;
    await route.fulfill({ response, json });
  });
  await page.route('**/api/actions/operator.customerDetail', async route => {
    if (route.request().postDataJSON().customerId !== otherBuyer.customerId) return route.fallback();
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.value.customer, { customerId: otherBuyer.customerId, email: otherBuyer.email, principalId: otherBuyer.customerId });
    Object.assign(json.value, { subscriptions: [], orders: [] });
    await route.fulfill({ response, json });
  });
  await drawer.getByRole('link', { name: 'buyer@example.test' }).click();
  const linkedBuyer = page.getByTestId('admin-customer-drawer');
  await expect(linkedBuyer).toContainText('Marketing email consent · Unknown');
  await expect(linkedBuyer).not.toContainText('Confirmed courier pickup');
  const pause = linkedBuyer.getByRole('button', { name: 'Pause' });
  await expect(pause).toBeDisabled();
  await linkedBuyer.getByLabel('Reason for change').fill('Customer requested a later delivery');
  await linkedBuyer.getByLabel('New date and time (UTC)').fill('2027-02-20T14:00');
  await linkedBuyer.getByRole('button', { name: 'Shift next date' }).click();
  await expect(linkedBuyer).toContainText('2027-02-20T14:00:00.000Z');
  await linkedBuyer.getByLabel('Reason for change').fill('Customer requested time away');
  const cancel = linkedBuyer.getByRole('button', { name: 'Cancel subscription' });
  await expect(cancel).toBeDisabled();
  await linkedBuyer.getByLabel('I confirm stopping future renewals').check();
  await expect(cancel).toBeEnabled();
  const pauseRequests: string[] = [];
  let releasePause!: () => void;
  const pauseGate = new Promise<void>(resolve => { releasePause = resolve; });
  await page.route('**/api/actions/operator.subscriptionPause', async route => {
    const req = route.request();
    pauseRequests.push(JSON.stringify([req.headers()['idempotency-key'], req.postDataJSON()]));
    if (pauseRequests.length === 1) { await pauseGate; return route.abort(); }
    await route.continue();
  });
  await pause.click();
  await expect.poll(() => pauseRequests.length).toBe(1);
  const retryPause = linkedBuyer.getByRole('button', { name: 'Retry same request' });
  const inspectBuyer = page.getByTestId('inspect-customer-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1');
  const inspectOther = page.getByTestId('inspect-customer-' + otherBuyer.customerId);
  await inspectOther.click();
  await expect(linkedBuyer).toContainText(otherBuyer.email);
  const lostPause = page.waitForEvent('requestfailed', req => req.url().endsWith('/operator.subscriptionPause'));
  releasePause();
  await lostPause;
  await expect(retryPause).toHaveCount(0);
  await inspectBuyer.click();
  await expect(retryPause).toBeEnabled();
  await inspectOther.click();
  await expect(linkedBuyer).toContainText(otherBuyer.email);
  await expect(retryPause).toHaveCount(0);
  await inspectBuyer.click();
  await expect(retryPause).toBeEnabled();
  await linkedBuyer.getByRole('button', { name: 'Close' }).click();
  await expect(linkedBuyer).toBeHidden();
  await inspectBuyer.click();
  await expect(linkedBuyer.getByLabel('Reason for change')).toBeDisabled();
  await expect(linkedBuyer.getByRole('status')).toContainText('No confirmation received. Pause');
  await expect(linkedBuyer.getByRole('status')).toContainText('Customer requested time away');
  await retryPause.click();
  await expect(linkedBuyer).toContainText('paused');
  expect(pauseRequests).toEqual([pauseRequests[0], pauseRequests[0]]);
  expect(JSON.parse(pauseRequests[0]!)[0]).toBeTruthy();
  expect(pauseRequests[0]).toContain('Customer requested time away');
  await expect(cancel).toBeDisabled();
  await linkedBuyer.getByRole('link', { name: 'OL-1001' }).click();
  await expect(evidence).toContainText('Activation · active');
  await expect(evidence).toContainText('Subscription · paused');
  await expect(evidence).not.toContainText(/Next cycle|Next charge|Renewal/u);
  await expect(evidence).toContainText('PAIR');
  await expect(drawer.getByTestId('oms-timeline')).toContainText('Internal: Confirmed courier pickup');

  await expect(drawer.getByRole('button', { name: 'Record completed external refund' })).toBeDisabled();
  const detailPath = '**/api/actions/operator.omsGetOrderDetail';
  await page.route(detailPath, async route => {
    if (commands.length === 3) return route.abort();
    const response = await route.fetch();
    const json = await response.json();
    const order = json.value.order;
    if (order.status === 'paid') order.actionEligibility.markRefunded = { allowed: true, reason: null };
    if (order.status === 'pending_payment') order.actionEligibility.cancelOrder = { allowed: true, reason: null };
    await route.fulfill({ response, json });
  });
  const decision = drawer.getByTestId('oms-decision');
  const confirm = decision.getByRole('checkbox');
  const submit = decision.locator('button[type=submit]');
  const reason = decision.getByRole('textbox', { name: 'Reason' });
  await drawer.getByRole('button', { name: 'Place manual hold' }).click();
  await expect(confirm).toBeDisabled();
  await decision.getByRole('combobox').selectOption('risk_review');
  await confirm.check();
  await submit.click();
  await expect(drawer.getByRole('status')).toContainText('active');
  await drawer.getByRole('button', { name: 'Release exact hold' }).click();
  await expect(decision.getByRole('combobox')).toHaveValue('');
  await expect(decision.getByRole('combobox')).toContainText('risk_review');
  await decision.getByRole('combobox').selectOption({ index: 1 });
  await reason.fill('Review complete');
  await confirm.check();
  await submit.click();
  await expect(drawer.getByRole('status')).toContainText('released');
  const refund = drawer.getByRole('button', { name: 'Record completed external refund' });
  await expect(drawer.getByRole('button', { name: 'Cancel unpaid order' })).toBeDisabled();
  await refund.click();
  await expect(decision).toContainText('OL-1001');
  const amount = new Intl.NumberFormat('en', { style: 'currency', currency: config.market.currency })
    .format(config.offer.products[0]!.unitPrice.amountMinor / 100);
  await expect(decision).toContainText(amount);
  await expect(decision).toContainText('moves no money');
  await reason.fill('   ');
  await expect(submit).toBeDisabled();
  await decision.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(decision).toBeHidden();
  expect(commands).toHaveLength(0);
  await refund.click();
  await reason.fill('  External refund receipt 42  ');
  await expect(submit).toBeDisabled();
  await confirm.check();
  await submit.click();
  await expect(decision).toContainText('outcome is unknown');
  await expect(reason).toBeDisabled();
  // The lost reply may already be reflected in a new inspection of this order.
  await stubFirst(page, detailPath, async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.value.order.status = 'refunded';
    json.value.order.actionEligibility.markRefunded = { allowed: false, reason: 'already_refunded' };
    await route.fulfill({ response, json });
  });
  await openOrder1.click();
  await expect(drawer.getByRole('heading', { name: 'OL-1001 (refunded)' })).toBeVisible();
  await expect(reason).toBeDisabled();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(drawer.getByRole('status')).toContainText('refunded');
  expect(commands).toHaveLength(2);
  expect(commands[0]!.postDataJSON()).toEqual({ orderRef: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    reason: 'External refund receipt 42', confirmed: true, locale: 'en' });
  expect(commands[1]!.postDataJSON()).toEqual(commands[0]!.postDataJSON());
  const key = commands[0]!.headers()['idempotency-key'];
  expect(key).toBeTruthy();
  expect(commands[1]!.headers()['idempotency-key']).toBe(key);

  const openOrder2 = page.getByTestId('oms-open-order-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
  await openOrder2.click();
  await expect(drawer).toContainText('OL-1002');
  await expect(evidence).toContainText('No shipment recorded for this order.');
  await expect(evidence.locator('a[href^="?shipment="]')).toHaveCount(0);
  await expect(drawer.getByTestId('oms-note-form').locator('input[type="text"]')).toHaveValue('');
  await expect(drawer.locator('[role="status"]')).toHaveCount(0);
  expect(await drawer.evaluate(node => node.contains(document.activeElement))).toBe(true);
  await drawer.getByRole('button', { name: 'Cancel unpaid order' }).click();
  await expect(decision).toContainText('OL-1002');
  await expect(decision).toContainText('held purchase stock');
  await expect(reason).toHaveValue('');
  await reason.fill('Buyer requested cancellation');
  await confirm.check();
  const cancellation = page.waitForRequest('**/api/actions/operator.cancelUnpaid');
  await submit.click();
  await cancellation;
  // An inspection completed before the command reply cannot prove a successful reread.
  await stubFirst(page, detailPath, async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.value.order.customer.email = 'second-read@example.test';
    json.value.order.actionEligibility.cancelOrder = { allowed: true, reason: null };
    await route.fulfill({ response, json });
  });
  await openOrder2.click();
  await expect(drawer).toContainText('second-read@example.test');
  answerCancellation();
  await expect(drawer.getByRole('status')).toContainText('starter_order_transition_conflict');
  await expect(drawer.getByRole('alert')).toContainText('Reopen it');
  await expect(drawer.getByRole('button', { name: 'Cancel unpaid order' })).toBeDisabled();
  expect(commands).toHaveLength(3);
  expect(commands[2]!.postDataJSON()).toMatchObject({ orderRef: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
    reason: 'Buyer requested cancellation', confirmed: true });
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(openOrder2).toBeFocused();

  await page.unroute(detailPath);
  const saveNote = drawer.getByRole('button', { name: 'Save note' });
  const hold = drawer.getByRole('button', { name: 'Place manual hold' });
  for (const denied of [false, true]) {
    await openOrder1.click();
    await expect(hold).toBeEnabled();
    if (denied) await stubFirst(page, '**/api/actions/operator.omsAddNote', route =>
      route.fulfill({ json: { ok: false, code: 'operator_required' } }));
    let failReread!: () => void;
    const reread = new Promise<void>(resolve => { failReread = resolve; });
    const pending = await stubFirst(page, detailPath, async route => { await reread; await route.abort(); });
    await drawer.getByTestId('oms-note-form').getByRole('textbox').fill('Review shipping details');
    await saveNote.click();
    await expect(drawer.getByRole('status')).toContainText(denied ? 'operator_required' : 'Note added.');
    await expect.poll(() => pending.hits).toBe(1);
    await expect(hold).toBeDisabled();
    failReread();
    await expect(drawer.getByRole('alert')).toContainText('Reopen it');
    await expect(hold).toBeDisabled();
    await expect(saveNote).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
  }

  const csvCapRes = await page.request.post(`${origin}/api/actions/operator.omsExportCsv`, {
    headers: { Origin: origin, 'X-Starter-Request': '1', 'Content-Type': 'application/json', 'Idempotency-Key': 'pw-round2-csv-cap-check-01' },
    data: { mode: 'subscription_cycle', status: 'refunded' },
  });
  expect(csvCapRes.ok()).toBe(false);
  expect((await csvCapRes.json()).code).toBe('oms_export_row_limit_exceeded');

  await page.getByTestId('admin-tab-customers').click();
  await expect(page.getByTestId('admin-customers-view')).toContainText('buyer@example.test');
  const inspectCustomer1 = page.getByTestId('inspect-customer-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1');
  await inspectCustomer1.click();
  const cDrawer = page.getByTestId('admin-customer-drawer');
  await expect(cDrawer).toBeVisible();
  await expect(cDrawer).toHaveAttribute('role', 'dialog');
  await expect(cDrawer).toHaveAttribute('aria-modal', 'true');
  await cDrawer.getByTestId('customer-email-correction-form').locator('input[type="email"]').fill('corrected@example.test');
  await cDrawer.getByTestId('customer-email-correction-form').getByRole('button', { name: 'Correct email & revoke sessions' }).click();
  await expect(page.getByTestId('admin-customers-view')).toContainText('sessions revoked: true');
  await page.keyboard.press('Escape');
  await expect(cDrawer).toBeHidden();
  await expect(inspectCustomer1).toBeFocused();

  await stubFirst(page, '**/api/actions/operator.dunningList', async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.value.totalCount = 26;
    await route.fulfill({ response, json: data });
  });
  await page.getByTestId('admin-tab-dunning').click();
  const retryRenewal = page.getByTestId('dunning-retry-dddddddd-dddd-4ddd-8ddd-ddddddddddd1');
  await expect(retryRenewal).toBeVisible();
  const dunning = page.getByTestId('admin-dunning-view');
  const nextDunning = dunning.getByRole('button', { name: 'Next', exact: true });
  await expect(nextDunning).toBeEnabled();
  let answerRetry!: () => void, answerList!: () => void;
  const retryReply = new Promise<void>(resolve => { answerRetry = resolve; });
  const listReply = new Promise<void>(resolve => { answerList = resolve; });
  await stubFirst(page, '**/api/actions/operator.dunningRetry', async route => {
    await retryReply;
    await route.continue();
  });
  // A stale list read can still describe the just-queued attempt as due.
  await stubFirst(page, '**/api/actions/operator.dunningList', async route => {
    await listReply;
    const response = await route.fetch();
    const data = await response.json();
    data.value.totalCount = 26;
    Object.assign(data.value.items[0], { state: 'retry_scheduled', retryEligible: true, nextRetryAt: new Date().toISOString() });
    await route.fulfill({ response, json: data });
  });
  await retryRenewal.click();
  await expect(nextDunning).toBeDisabled();
  answerRetry();
  await expect(dunning).toContainText('Retry queued');
  await expect(nextDunning).toBeDisabled();
  answerList();
  await expect(nextDunning).toBeEnabled();
  await expect(dunning.getByRole('listitem')).toContainText('Payment pending');
  await expect(dunning.getByRole('button', { name: 'Retry renewal' })).toHaveCount(0);

  // The attempt count can stay unchanged when support must switch from retry to manual review.
  const originalOrder = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await stubFirst(page, '**/api/actions/operator.dunningList', async route => {
    expect(route.request().postDataJSON().includePayment).toBe(true);
    const response = await route.fetch();
    const data = await response.json();
    Object.assign(data.value.items[0], { state: 'review_required', issue: 'tax', netFixed: true, retryEligible: false,
      originalPayment: { orderId: originalOrder, amountMinor: 2345, currency: 'USD' } });
    await route.fulfill({ response, json: data });
  });
  await dunning.getByRole('button', { name: 'Refresh renewals' }).click();
  await expect(dunning).toContainText('Manually review the order');
  await expect(dunning).toContainText('23.45');
  await expect(dunning.getByRole('link', { name: 'Inspect payment on the order' })).toHaveAttribute('href', '?order=' + originalOrder);
  await expect(dunning).not.toContainText('Payment pending');
  await expect(retryRenewal).toHaveCount(0);

  await page.getByTestId('admin-tab-staff').click();
  await expect(page.getByTestId('admin-staff-view')).toContainText('admin@example.test');
  await page.getByTestId('admin-invite-form').locator('input[type="email"]').fill('ops2@example.test');
  await page.getByTestId('admin-invite-form').getByRole('button', { name: 'Invite operator' }).click();
  await expect(page.getByTestId('admin-staff-view')).toContainText('ops2@example.test');

  const checkedPrincipals: string[] = [];
  page.on('request', request => {
    if (request.url().endsWith('/api/actions/operator.systemDiagnostics')) checkedPrincipals.push(request.postDataJSON().expectedPrincipalId);
  });
  await page.getByTestId('admin-tab-diagnostics').click();
  const access = page.getByTestId('admin-diagnostics-view');
  await expect(access).toContainText('Invitations · yes / Access removal · yes');
  await expect(access).toContainText('Renewal retry · yes / Live return refunds · yes');
  await expect(access).toContainText('Verify access in the PostgreSQL store.');
  const principal = checkedPrincipals[0]!;
  await expect(access).toContainText(principal);

  let finishSnapshot!: () => void;
  const snapshotReply = new Promise<void>(resolve => { finishSnapshot = resolve; });
  await stubFirst(page, '**/api/actions/operator.systemDiagnostics', async route => {
    await snapshotReply;
    await route.fulfill({ status: 503, json: { ok: false, code: 'operator_diagnostics_unavailable' } });
  });
  await access.getByRole('button', { name: 'Run store health snapshot' }).click();
  try {
    await expect(access).not.toContainText('Shift access');
  } finally {
    finishSnapshot();
  }
  await expect(access.getByRole('alert')).toContainText('Could not load diagnostics');
  await expect(access).not.toContainText('Connected actions');
  await access.getByRole('button', { name: 'Try again' }).click();
  await expect(access).toContainText('Invitations · yes / Access removal · yes');
  expect(checkedPrincipals).toEqual([principal, principal, principal]);

  const returns = page.getByTestId('admin-returns-view');
  const returnId = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
  await page.goto(origin + '/admin?returns=1');
  const row = returns.locator('[data-return-id="' + returnId + '"]');
  await row.getByRole('link', { name: returnId }).click();
  await expect(page).toHaveURL(origin + '/admin?return=' + returnId + '#returns');
  await expect(row).toBeInViewport();
  // Another refund may have paid this return. The operator names it, sees both amounts, and no money is sent.
  const other = randomUUID(), paidBy = randomUUID(), links: unknown[] = [];
  let before: Record<string, unknown> | null = null;
  let answer: 'refused' | 'lost' | 'recorded' = 'refused';
  const change = (operation: string, value: () => Record<string, unknown>) => page.route('**/api/actions/' + operation, async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.value, value());
    await route.fulfill({ response, json });
  });
  const createdAt = new Date().toISOString();
  await change('operator.returnInspect', () => ({ status: 'approved', receivedAt: createdAt }));
  await change('operator.refundPreview', () => links.length ? { blocked: 'refunded', offer: null, approvedMinor: 500, paidMinor: 2500, refundedMinor: 1000 }
    : before ?? { blocked: 'return_refund_found', offer: null, approvedMinor: 500,
      found: [{ refundId: other, amountMinor: 1500, createdAt }, { refundId: paidBy, amountMinor: 1000, createdAt }] });
  await page.route('**/api/actions/operator.returnLinkRefund', async route => {
    if (answer === 'refused') return route.fulfill({ json: { ok: false, code: 'order_refund_return_changed' } });
    if (answer === 'lost') return route.abort('connectionreset');
    links.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, value: { returnRequestId: returnId, refundId: paidBy, amountMinor: 1000, approvedMinor: 500 } } });
  });
  await returns.getByRole('button', { name: 'Refresh' }).click();
  await row.getByRole('button', { name: 'Refund', exact: true }).click();
  const payout = row.getByTestId('refund-form'), record = payout.getByRole('button', { name: 'Record this refund' });
  // Without one refund for all units there is nothing to choose, and the form asks for no second payment.
  for (const [blocked, texts] of [
    ['return_refund_found', ['none covers all of them', 'only what is still missing, or nothing', 'this one stays in the list']],
    ['return_amount', ['The store cannot connect such a refund to this return', 'the return stays in the list']],
    ['pending', ['If the answer stays the same']],
  ] as const) {
    before = { blocked, offer: null, found: [], approvedMinor: 500 };
    await returns.getByRole('button', { name: 'Refresh' }).click();
    await expect(payout).toHaveAttribute('data-refund-blocked', blocked);
    for (const text of texts) await expect(payout).toContainText(text);
    await expect(payout.getByRole('radio')).toHaveCount(0);
  }
  before = null;
  await returns.getByRole('button', { name: 'Refresh' }).click();
  await expect(payout).toHaveAttribute('data-refund-blocked', 'return_refund_found');
  await expect(payout).toContainText('Nothing was sent');
  const choices = payout.getByRole('radio'), agree = payout.getByRole('checkbox');
  await expect(choices).toHaveCount(2);
  await expect(agree).toHaveCount(0);
  await expect(record).toBeDisabled();
  await choices.last().check();
  await expect(payout).toContainText(/the refund of .*10[.,]00.* paid for this return, although .*5[.,]00.* was approved. This cannot be undone/u);
  await agree.check();
  // Another choice needs its own confirmation.
  await choices.first().check();
  await expect(agree).not.toBeChecked();
  await expect(record).toBeDisabled();
  // A refusal recorded nothing. A lost reply says only that the state below decides.
  for (const [reply, message] of [['refused', 'Nothing was recorded'], ['lost', 'The store did not confirm the result']] as const) {
    answer = reply;
    await choices.last().check();
    await agree.check();
    await record.click();
    await expect(payout.getByTestId('refund-status')).toContainText(message);
    await expect(payout).toHaveAttribute('data-refund-blocked', 'return_refund_found');
    await expect(agree).toHaveCount(0);
  }
  answer = 'recorded';
  await choices.last().check();
  await agree.check();
  await record.click();
  await expect(payout).toHaveAttribute('data-refund-blocked', 'refunded');
  await expect(payout).toContainText('A recorded refund paid this return');
  await expect(record).toHaveCount(0);
  expect(links).toMatchObject([{ returnRef: returnId, refundRef: paidBy, confirmed: true }]);
  for (const operation of ['returnInspect', 'refundPreview', 'returnLinkRefund']) await page.unroute('**/api/actions/operator.' + operation);
  await stubFirst(page, '**/api/actions/operator.returnInspect', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.value.returnRequestId = randomUUID();
    await route.fulfill({ response, json });
  });
  const refreshReturn = returns.getByRole('button', { name: 'Refresh' });
  await refreshReturn.click();
  await expect(returns.getByRole('alert')).toContainText('starter_response_invalid');
  const manualIds = page.locator('#returns [name=returnRef]');
  await expect(manualIds).toHaveCount(2);
  await expect(manualIds.first()).toHaveValue('');
  await expect(manualIds.last()).toHaveValue('');
  await expect(returns.locator('[data-return-id]')).toHaveCount(0);
  await refreshReturn.click();
  await row.getByRole('link', { name: /Check refund/ }).click();
  await expect(drawer).toContainText('OL-1001');
  await page.goto(origin + '/admin?return=' + returnId + '&return=' + randomUUID() + '#returns');
  await expect(returns.getByRole('alert')).toContainText('starter_input_invalid');
  await expect(returns.locator('[data-return-id]')).toHaveCount(0);
  await expect(manualIds.first()).toHaveValue('');
  await expect(manualIds.last()).toHaveValue('');
  await page.goto(origin + '/admin?return=bad#returns');
  await expect(returns.getByRole('alert')).toContainText('starter_input_invalid');
  await expect(returns.locator('[data-return-id]')).toHaveCount(0);
  await page.getByTestId('admin-tab-orders').click();
  await expect(page).toHaveURL(origin + '/admin');

  await page.route('**/api/actions/operator.workspaceMetadata', async route => {
    const response = await route.fetch();
    const data = await response.json();
    Object.assign(data.value.capabilities, { dunningRetry: false, returnIssueRefund: false, privacyApproveExport: false,
      privacyExecuteErasure: false, adminInvite: false, adminRemove: false });
    await route.fulfill({ response, json: data });
  });
  await page.reload();
  await stubFirst(page, '**/api/actions/operator.dunningList', route => route.fulfill({
    status: 503, json: { ok: false, code: 'operator_dunning_unavailable' },
  }));
  await page.getByTestId('admin-tab-dunning').click();
  await expect(dunning.getByRole('alert')).toContainText('Could not load renewals');
  await expect(dunning).not.toContainText('No renewals');
  await expect(dunning).toContainText('Manual retry is not connected');
  await stubFirst(page, '**/api/actions/operator.dunningList', route => route.fulfill({
    json: { ok: true, value: { items: [], totalCount: 0, page: 1, pageSize: 25 } },
  }));
  await dunning.getByRole('button', { name: 'Try again' }).click();
  await expect(dunning).toContainText('No renewals need attention');
  await page.getByTestId('admin-tab-staff').click();
  await expect(page.getByTestId('admin-staff-view')).toContainText('Invitations are not connected');
  await expect(page.getByTestId('admin-staff-view')).toContainText('Access revocation is not connected');
  await expect(page.getByTestId('admin-staff-view').locator('button')).toHaveCount(0);
  await page.getByTestId('admin-tab-dunning').click();
  await expect(dunning).toContainText('Payment pending');
  await expect(dunning.getByRole('button', { name: 'Retry renewal' })).toHaveCount(0);

  await stubFirst(page, '**/api/actions/operator.systemDiagnostics', route => route.fulfill({
    status: 503, json: { ok: false, code: 'operator_diagnostics_unavailable' },
  }));
  for (const [tab, viewId] of [
    ['returns', 'admin-returns-view'],
    ['communications', 'admin-comms-view'],
    ['privacy', 'admin-privacy-view'],
    ['settings', 'admin-settings-view'],
    ['diagnostics', 'admin-diagnostics-view'],
  ] as const) {
    await page.getByTestId(`admin-tab-${tab}`).click();
    const view = page.getByTestId(viewId);
    await expect(view).toBeVisible();
    if (tab === 'returns') {
      await expect(view).not.toContainText('Refund settlement is not connected');
      await expect(view.getByRole('button', { name: /Issue refund|Request remaining order refund/ })).toHaveCount(0);
    }
    if (tab === 'settings') {
      await expect(view).toContainText('Source: fixture');
      await expect(view).toContainText('Last sync: unknown');
    }
    if (tab === 'communications') {
      await expect(view).toContainText('Read only');
      await expect(view).toContainText('order.paid');
      await expect(view.getByRole('button', { name: 'Show history' })).toBeVisible();
      await expect(view.getByRole('button', { name: 'Send again' })).toHaveCount(0);
    }
    if (tab === 'diagnostics') {
      await expect(view.getByRole('alert')).toContainText('Could not load diagnostics');
      await expect(view).not.toContainText('Failed renewals');
      await expect(view).not.toContainText('Shift access');
      await view.getByRole('button', { name: 'Try again' }).click();
      await expect(view).toContainText('Failed renewals');
      await expect(view).toContainText('Scripted fixture · Order notes: yes · Email correction: yes');
      await expect(view).toContainText('Invitations · no / Access removal · no');
      await expect(view).toContainText('Renewal retry · no / Live return refunds · no');
      // Workspace metadata came from a different administrator than the current session.
      await stubFirst(page, '**/api/actions/operator.workspaceMetadata', async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.value.operator.principalId = randomUUID();
        await route.fulfill({ response, json });
      });
      await page.reload();
      await page.getByTestId('admin-tab-diagnostics').click();
      await expect(authGate).toBeVisible();
      await expect(view).toHaveCount(0);
    }
    if (tab === 'privacy') {
      await expect(view).toContainText('Export approval is not connected');
      await expect(view).toContainText('Erasure is not connected');
      await expect(view.getByRole('button', { name: /Approve export|Execute erasure/ })).toHaveCount(0);
    }
  }
});
