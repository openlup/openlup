import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { digestStorefrontFiles, parseStorefrontProofFile } from '@openlup/platform/lifecycle';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { createPageHandle, runStorefrontScenario } from '@openlup/platform/storefront/testing';
import { arrangeCheckout, commandMatchers } from './storefront-adapter.js';

const scenario = 'reload_pending_attempt';
const address = `/api/fixtures/scenario/${scenario}`;
const proofURL = new URL('./storefront-proof.json', import.meta.url);
const dist = fileURLToPath(new URL('./dist/', import.meta.url));
const origin = () => env.FIXTURE_ORIGIN;

async function buildIdentity(proofText) {
  const files = await readdir(dist, { recursive: true, withFileTypes: true });
  const client = await Promise.all(files.filter(file => file.isFile()).map(async file => {
    const path = join(file.parentPath, file.name);
    return { path: relative(dist, path).split(sep).join('/'), bytes: await readFile(path) };
  }));
  const packages = await Promise.all(['@openlup/core', '@openlup/platform'].map(async name => {
    const { default: { version } } = await import(`${name}/package.json`, { with: { type: 'json' } });
    return { name, version };
  }));
  return {
    packages,
    clients: [{ name: 'storefront-fixture-ui', digest: await digestStorefrontFiles(client) }],
    proofFile: await digestStorefrontFiles([{ path: 'storefront-proof.json', bytes: new TextEncoder().encode(proofText) }]),
  };
}

async function expectNoHorizontalScroll(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
}

test('fixture runner recovers the pending attempt after reload', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const proofText = await readFile(proofURL, 'utf8');
  const parsed = parseStorefrontProofFile(proofText);
  if (!parsed.ok) throw new Error(`${parsed.refusal.code}: ${parsed.refusal.fix}`);
  const { proofFile } = parsed;
  const open = await page.goto(`${origin()}${address}`);
  expect(open.headers()['x-openlup-data-mode']).toBe('fixture');
  expect(open.headers()['content-security-policy']).toContain("script-src 'self'");
  await expect(page.locator('script:not([src])')).toHaveCount(0);

  let placedOrder;
  page.on('response', response => {
    if (new URL(response.url()).pathname === commandMatchers.create.path && response.ok()) {
      placedOrder = response.json();
    }
  });
  const result = await runStorefrontScenario({
    scenario,
    page: createPageHandle(page, { origin: origin() }),
    tier: 'fixture_preview',
    profile: proofFile.configurations[0],
    width: proofFile.widths[0],
    proofFile,
    adapter: {
      actions: { [storefrontAnchor.action.continue_payment]: '#continue-payment' },
      arrange: context => arrangeCheckout(context, address, () => expectNoHorizontalScroll(page)),
      commands: commandMatchers,
    },
    observer: {
      kind: 'fixture',
      async ledger(subject) {
        const response = await page.request.get(`${origin()}/api/fixtures/observer`, { params: { subject } });
        expect(response.ok()).toBe(true);
        return (await response.json()).value;
      },
    },
    outcomes: {
      capabilities: ['pending', 'settled_after_pending'],
      async produce(outcome) {
        const { value: { token, orderRef } } = await placedOrder;
        const response = await page.request.post(`${origin()}/api/actions/checkout.paymentSimulate`, {
          headers: { Origin: origin(), 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
          data: { token, orderRef, outcome: outcome === 'pending' ? 'indeterminate' : 'captured' },
        });
        expect(response.ok()).toBe(true);
      },
    },
    build: await buildIdentity(proofText),
    harness: { runnerVersion: '1.5.1' },
    runId: randomUUID(),
    clock: { now: Date.now },
    quietMs: 100,
    timeoutMs: 5_000,
  });
  expect(result.kind).toBe('verdict');
  const { verdict } = result;
  const verdictPath = testInfo.outputPath('storefront-verdict.json');
  await writeFile(verdictPath, `${JSON.stringify(verdict, null, 2)}\n`);
  await testInfo.attach('storefront-verdict', { path: verdictPath, contentType: 'application/json' });
  expect(verdict.findings).toEqual([]);
  expect(verdict.result).toBe('passed');
  expect(verdict.control.applied).toBe(true);
  await expectNoHorizontalScroll(page);
});

test('a staged recovery link reads status and an expired link announces its refusal', async ({ page }) => {
  await page.goto(`${origin()}/api/fixtures/state/checkout.declined`);
  await expect(page.getByRole('status').filter({ hasText: 'Payment declined' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry payment' })).toBeEnabled();
  await expectNoHorizontalScroll(page);

  await page.goto(`${origin()}/api/fixtures/state/checkout.recovery_link_expired`);
  await expect(page.getByRole('alert')).toHaveText('This payment recovery link has expired.');
  await expect(page.getByRole('button', { name: 'Retry payment' })).toHaveCount(0);
});
