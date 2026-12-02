import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { storefrontFixtureStates } from '@openlup/platform/storefront/testing';
import { createApplication } from '../host/server.ts';
import { createFixtureHost, readFixtureProof } from '../host/fixture-mode.ts';
import { selectConfiguration } from '../owned/store.config.ts';

test.skip(!existsSync(new URL('../owned/storefront-proof.json', import.meta.url)), 'Fixture journeys require the owned proof file.');
let host: ReturnType<typeof createApplication>;
let origin: string;

test.beforeAll(async () => {
  const config = selectConfiguration((await readFixtureProof()).configurations[0]);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('test port unavailable');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const fixture = await createFixtureHost(config);
  host = createApplication(undefined, config, address.port, { dataMode: 'fixture', fixture }).listen(address.port, '127.0.0.1');
  await once(host, 'listening');
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  if (host) await new Promise<void>(resolve => host.close(() => resolve()));
});

for (const state of storefrontFixtureStates) {
  test(`fixture address opens ${state.id}`, async ({ page }) => {
    const response = await page.goto(`${origin}/api/fixtures/state/${state.id}`);
    const refusal = state.id === 'checkout.tax_added' ? 'starter_fixture_tax_adapter_required'
      : state.id === 'checkout.declined_retry_same_attempt' ? 'starter_fixture_card_element_required' : null;
    if (refusal) {
      expect(response?.status()).toBe(409);
      expect(await response?.json()).toMatchObject({ ok: false, code: refusal });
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
  });
}

test('fixture price change requires a second review before creating an order', async ({ page }) => {
  const quote = () => page.waitForResponse(response => response.url().endsWith('/api/actions/offer.validate') && response.ok());
  const initial = quote();
  await page.goto(`${origin}/api/fixtures/state/checkout.price_changed`);
  const terms = page.locator('[data-openlup-field="terms_accepted"]');
  const submit = page.locator('[data-openlup-action="place_order"]');
  await expect(terms).toBeVisible();
  const before = (await (await initial).json()).value.totalMinor;
  await terms.check();
  const refused = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
  const refreshed = quote();
  await submit.click();
  expect(await (await refused).json()).toMatchObject({ ok: false, code: 'starter_quote_price_changed' });
  expect((await (await refreshed).json()).value.totalMinor).toBe(before + 1);
  await expect(terms).not.toBeChecked();
  await terms.check();
  const accepted = page.waitForResponse(response => response.url().endsWith('/api/actions/checkout.create'));
  await submit.click();
  expect(await (await accepted).json()).toMatchObject({ ok: true });
});
