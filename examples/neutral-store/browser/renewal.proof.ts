import { market } from '../owned/market.config.ts';
import { formatAmount, toDisplayAmount } from '@openlup/platform/storefront';
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { copy } from '../owned/copy.ts';
import { buyerCopy } from '../client/buyer-view.ts';
import { configurations } from '../owned/store.config.ts';
import { routes } from '../shared/routes.ts';

interface Fixture {
  email: string; identityMailbox: string; subscriptionId: string;
  nextCharge: { amountMinor: number; currency: string; chargeAt: string };
  order: { orderId: string; total: { amountMinor: number; currency: string } };
}

test('customer reads the next charge and renewal order after the scheduled run', async ({ page }) => {
  const path = test.info().config.metadata.renewalFixture;
  if (typeof path !== 'string') throw new Error('starter_browser_renewal_fixture_required');
  const material: Fixture = JSON.parse(await readFile(path, 'utf8'));
  await page.goto(routes.auth[market.defaultLocale]);
  await page.getByLabel(copy[market.defaultLocale].email, { exact: true }).fill(material.email);
  await page.getByRole('button', { name: copy[market.defaultLocale].sendSignIn, exact: true }).click();
  await expect(page.locator('.action-result').first()).toContainText(buyerCopy.codeRequested[market.defaultLocale]);
  const messages = (await readFile(material.identityMailbox, 'utf8')).trim().split('\\n').filter(Boolean).map(line => JSON.parse(line));
  const challenge = messages.filter(row => row.email === material.email).at(-1)?.token;
  if (typeof challenge !== 'string') throw new Error('starter_browser_renewal_challenge_missing');
  try {
    await page.getByLabel(copy[market.defaultLocale].otp, { exact: true }).evaluate((element, value) => { (element as HTMLInputElement).value = value; }, challenge);
  } catch { throw new Error('starter_browser_renewal_challenge_control_failed'); }
  await page.getByRole('button', { name: copy[market.defaultLocale].verifyOtp, exact: true }).click();
  await expect(page).toHaveURL(new URL(routes.account[market.defaultLocale], page.url()).href);
  await page.goto(routes.account[market.defaultLocale]);
  const locale = market.defaultLocale;
  const amount = (value: { amountMinor: number; currency: string }) => formatAmount(toDisplayAmount(value.amountMinor, value.currency), { locale });
  const subscription = page.locator(`[data-subscription="${material.subscriptionId}"]`);
  await expect(subscription).toBeVisible();
  // The card shows the formatted charge and its day; the raw minor units and timestamp are not on the page.
  await expect(subscription).toContainText(amount(material.nextCharge));
  await expect.soft(subscription.locator('[data-next-charge]')).toContainText(new Intl.DateTimeFormat(locale, { timeZone: Object.values(configurations)[0]!.market.timezone, dateStyle: 'long' })
    .format(new Date(material.nextCharge.chargeAt)));
  const orders = page.locator('[data-account-orders]');
  await orders.getByRole('button', { name: copy[locale].reload, exact: true }).click();
  const order = orders.locator(`[data-order="${material.order.orderId}"]`);
  await expect.soft(order).toHaveCount(1);
  if (await order.count() !== 1) return;
  await expect(order.getByRole('heading', { name: material.order.orderId, exact: true })).toBeVisible();
  await expect(order).toContainText(amount(material.order.total));
});
