import { expect, test } from '@playwright/test';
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
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { createPageHandle, runStorefrontScenario, storefrontFixtureStates, storefrontScenarios } from '@openlup/platform/storefront/testing';
import { purchaseRecordKey } from '../client/purchase.ts';
import { readStorefrontProof, starterStorefrontCommands, storefrontBuildIdentity, storefrontTestTimeoutMs } from './storefront-proof-kit.ts';
import { bindOfflineCardElement, offlineCardModule } from './card-payment-element.ts';
import { createApplication } from '../host/server.ts';
import { createFixtureHost, readFixtureProof } from '../host/fixture-mode.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { parseSelectionEntry } from '../shared/selection-entry.ts';
import { captureState, writeStatesSheet } from './states-sheet.ts';

test.skip(!existsSync(new URL('../owned/storefront-proof.json', import.meta.url)), 'Fixture journeys require the owned proof file.');
let host: ReturnType<typeof createApplication>;
let origin: string;
let config: ReturnType<typeof selectConfiguration>;
let states: { id: string; address: string }[];

test.beforeAll(async () => {
  states = JSON.parse(execFileSync(process.execPath, ['lifecycle.mjs', 'preview', '--states', '--json'], { encoding: 'utf8' }));
  expect(states).toEqual(storefrontFixtureStates.map(({ clock: _clock, seed: _seed, ...state }) => ({
    ...state, address: `/api/fixtures/state/${state.id}`,
  })));
  config = selectConfiguration((await readFixtureProof()).configurations[0]);
  const fixture = await createFixtureHost(config);
  host = createApplication(undefined, config, 0, { dataMode: 'fixture', fixture }).listen(0, '127.0.0.1');
  await once(host, 'listening');
  const address = host.address();
  if (!address || typeof address === 'string') throw new Error('test port unavailable');
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  if (host) await new Promise<void>(resolve => host.close(() => resolve()));
});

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
    const child = spawn(process.execPath, ['host/server.ts', '--configuration', config.id,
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
        fix: expect.stringContaining('shared/transport.ts'), docs: expect.stringContaining('#own-the-client') } });
    } finally {
      lines.close();
      child.kill();
      await closed;
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const state of storefrontFixtureStates) {
  test(`fixture address opens ${state.id}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const response = await page.goto(origin + states.find(value => value.id === state.id)!.address);
    const refusal = state.id === 'checkout.tax_added' ? 'starter_fixture_tax_adapter_required' : null;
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
    if (state.id === 'account.signed_in') {
      const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription'))!;
      await expect(page.locator('[data-care-state="active"]')).toHaveCount(1);
      await expect(page.getByTestId('subscription-editor-entries')).toContainText(product.name[config.market.defaultLocale]);
    }
  });
}

for (const policy of ['refuse_changed', 'update_in_place'] as const) {
  test(`fixture checkout checks fresh totals and preserves ${policy} replay`, async ({ request }, info) => {
    const proof = await readFixtureProof();
    const proofFile = info.outputPath('fixture-proof.json');
    await mkdir(info.outputDir, { recursive: true });
    await writeFile(proofFile, JSON.stringify({ ...proof, changedPayloadPolicy: policy }));
    const fixture = await createFixtureHost(config, 'browse.default', pathToFileURL(proofFile));
    const server = createApplication(undefined, config, 0, { dataMode: 'fixture', fixture }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test port unavailable');
    const base = `http://127.0.0.1:${address.port}`;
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
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
}

test('the state sheet captures staged card retry and resumed handoff', async ({ browser }, info) => {
  const ids = ['checkout.declined_retry_same_attempt', 'checkout.handoff_resumed'];
  const configured = await readStorefrontProof(process.cwd(), 'fixture_preview');
  const identity = await storefrontBuildIdentity(process.cwd(), configured, undefined, 'fixture_preview');
  await writeStatesSheet(info.outputDir, identity.build.clients[0]!.digest, (state, width, scenario) =>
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
  const configured = await readStorefrontProof(process.cwd(), 'fixture_preview');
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
    commands: starterStorefrontCommands, ...identity, runId: randomUUID(), clock: { now: Date.now }, quietMs: 100, timeoutMs: 5_000,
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
