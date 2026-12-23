import { market } from '../owned/market.config.ts';
import { test as base, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copy } from '../owned/copy.ts';
import { buyerCopy } from '../client/buyer-view.ts';
import { routes } from '../shared/routes.ts';
import { expectNativeBindings } from './native-intake-contract.ts';
import { acquisitionAddresses } from '../owned/acquisition-addresses.ts';

/** Explicit real-database recipe; select this file with testMatch in a local proof config. */
export interface IntakeProofOptions { composeProject: string; operatorEmail: string; customerEmail: string }
const test = base.extend<IntakeProofOptions>({
  composeProject: ['', { option: true }],
  operatorEmail: ['', { option: true }],
  customerEmail: ['', { option: true }],
});

test('native public intake, operator authority, quotas and restart persistence', async ({
  page, context, baseURL, composeProject, operatorEmail, customerEmail,
}) => {
  test.setTimeout(150000);
  if (!baseURL || !/^[a-z0-9-]+$/.test(composeProject) || !operatorEmail || !customerEmail) {
    throw new Error('native_intake_proof_fixture_required');
  }
  const compose = (...args: string[]) => execFileSync('docker', ['compose', '--project-name', composeProject, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const action = async (operation: string, data: Record<string, unknown> = {}, key = randomUUID()) => {
    const response = await page.request.post(`${baseURL}/api/actions/${operation}`, {
      headers: { Origin: baseURL, 'X-Starter-Request': '1', 'Idempotency-Key': key }, data,
    });
    return { status: response.status(), body: await response.json() };
  };
  const signIn = async (kind: 'operator' | 'customer', email: string, locale: typeof market.locales[number] = market.defaultLocale) => {
    const messages = () => {
      try { return compose('exec', '-T', '--user', 'node', 'application', 'cat',
        '/application/.context/captured-messages/identity.jsonl').trim().split('\n')
        .map(line => JSON.parse(line)).filter(message => message.email === email); }
      catch { return []; }
    };
    const secret = () => messages().at(-1)?.[kind === 'operator' ? 'code' : 'token'] ?? '';
    const previous = secret();
    let requested = Date.now();
    if (kind === 'operator') {
      await page.goto(routes.admin[locale]);
      const request = page.getByTestId('operator-otp-auth').locator('form').first();
      await request.locator('[type=email]').fill(email);
      const response = page.waitForResponse(item => item.url().endsWith('/api/auth/operator/otp/request'));
      await request.locator('[type=submit]').click();
      expect((await (await response).json()).ok).toBe(true);
    } else expect((await action('auth.request', { email })).body.ok).toBe(true);
    requested = Date.now();
    let token = '';
    await expect.poll(() => {
      token = secret();
      return token !== previous && /^(?:\d{6}|[A-Za-z0-9_-]{43})$/.test(token);
    }).toBe(true);
    if (kind === 'operator') {
      const redemption = page.getByTestId('operator-otp-auth').locator('form').nth(1);
      await redemption.locator('[inputmode=numeric]').fill(token);
      const response = page.waitForResponse(item => item.url().endsWith('/api/auth/operator/otp/verify'));
      await redemption.locator('[type=submit]').click();
      expect((await (await response).json()).ok).toBe(true);
      await expect(page.getByTestId('operator-otp-auth')).toHaveCount(0);
    } else expect((await action('auth.verify', { token })).body.ok).toBe(true);
    return requested;
  };

  expectNativeBindings((await action('application.status')).body.value.bindings);
  expect((await action(['inquiry', 'submit'].join('.'))).status).toBe(404);
  for (const operation of ['operator.partners', 'operator.partnerTransition', 'operator.reviews', 'operator.reviewModerate']) {
    expect((await action(operation, { operatorRef: randomUUID() })).body.code).toBe('operator_required');
  }
  expect((await action('partners.submit', { email: 'invalid' })).body.code).toBe('starter_input_invalid');
  expect((await action('acquisition.submit', { consent: true })).body.code).toBe('starter_input_invalid');
  const intake = { consent: true, email: `tester-${randomUUID()}@example.test`,
    addressChoiceId: acquisitionAddresses[0]!.id, locale: market.defaultLocale };
  expect((await action('acquisition.submit', intake)).body).toMatchObject({ ok: true, value: { caseRef: expect.any(String) } });
  expect((await action('research.submit', { caseReference: 'unowned-case' })).body.code).toBe('host_binding_required');

  // No fabricated review/grant rows: these references must reach the real native refusal boundary.
  for (const [grant, readCode, submitCode] of [
    ['', 'access_grant_unavailable', 'access_grant_unavailable'],
    ['invalid', 'order_review_unavailable', 'order_review_invalid'],
    [`review-grant:${randomUUID()}`, 'order_review_unavailable', 'order_review_unavailable'],
    [`order:${randomUUID()}`, 'order_review_unavailable', 'order_review_invalid'],
  ]) {
    expect((await action('review.read', { grant })).body).toEqual({ ok: false, code: readCode });
    expect((await action('review.submit', { grant, rating: 5, comment: 'Fictional feedback' })).body)
      .toEqual({ ok: false, code: submitCode });
  }

  await page.goto(routes.partners[market.defaultLocale]);
  const form = page.locator('main form');
  const partnerEmail = `partner-${randomUUID()}@example.test`;
  for (const [name, value] of Object.entries({ company: 'Fictional Studio', firstName: 'Alex', lastName: 'Example', email: partnerEmail }))
    await form.locator(`[name=${name}]`).fill(value);
  const submission = page.waitForResponse(response => response.url().endsWith('/api/actions/partners.submit'));
  await form.getByRole('button', { name: copy[market.defaultLocale].sendInquiry, exact: true }).click();
  const receipt = await (await submission).json();
  expect(receipt.ok).toBe(true);
  expect(Object.keys(receipt.value)).toEqual(['caseRef']);
  expect(JSON.stringify(receipt)).not.toContain(partnerEmail);
  const caseRef = receipt.value.caseRef;
  await expect(form.locator('.action-result')).toContainText(buyerCopy.formSent[market.defaultLocale]);
  await expect(form.locator('.action-result')).toContainText(caseRef);
  const replay = page.waitForResponse(response => response.url().endsWith('/api/actions/partners.submit'));
  await form.getByRole('button', { name: copy[market.defaultLocale].sendInquiry, exact: true }).click();
  expect((await (await replay).json()).replayed).toBe(true);

  const inquiry = { company: 'Fictional Studio', country: 'ZZ', firstName: 'Alex', lastName: 'Example', email: partnerEmail };
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await action('partners.submit', inquiry)).body.code).toBe('partner_acquisition_conflict');
  }
  expect((await action('partners.submit', inquiry)).body.code).toBe('partner_acquisition_rate_limited');
  // Rotating email does not reset the independent socket-peer quota (five attempts).
  expect((await action('partners.submit', { ...inquiry, email: `second-${randomUUID()}@example.test` })).body.ok).toBe(true);
  expect((await action('partners.submit', { ...inquiry, email: `third-${randomUUID()}@example.test`, requesterKey: randomUUID() })).body.code)
    .toBe('partner_acquisition_rate_limited');

  await signIn('customer', customerEmail);
  for (const operation of ['operator.partners', 'operator.partnerTransition', 'operator.reviews', 'operator.reviewModerate']) {
    expect((await action(operation, { operatorRef: randomUUID() })).body.code).toBe('operator_required');
  }
  await action('auth.signOut');
  expect((await action('auth.operator', { email: 'unknown-operator@example.test' })).body.ok).toBe(true);
  expect((await action('auth.operator', { token: 'x'.repeat(43) })).body.code).toBe('starter_auth_invalid');
  const signedInAt = await signIn('operator', operatorEmail);
  expect((await action('operator.reviews')).body).toEqual({ ok: true, value: { items: [] } });
  expect((await action('operator.reviewModerate', { reviewRef: `order-review:${randomUUID()}`, action: 'publish' })).body.ok).toBe(false);
  expect((await action('operator.partnerTransition', { id: caseRef, expectedVersion: 0, status: 'invalid' })).body.code)
    .toBe('starter_input_invalid');

  await page.goto(routes.admin[market.defaultLocale] + '#partners');
  const panel = page.locator('#partners');
  await panel.getByRole('button', { name: copy[market.defaultLocale].readStatus, exact: true }).click();
  await expect(panel).toContainText(partnerEmail);
  const transition = panel.locator('form');
  await transition.locator('[name=id]').fill(caseRef);
  await transition.locator('[name=status]').selectOption('contacted');
  await transition.getByRole('button', { name: copy[market.defaultLocale].save, exact: true }).click();
  await expect(transition.locator('.action-result')).toContainText('contacted');
  expect((await action('operator.partnerTransition', { id: caseRef, expectedVersion: 1, status: 'contacted' })).body.code)
    .toBe('partner_acquisition_conflict');

  compose('restart', 'application');
  await expect.poll(async () => {
    try { return (await page.request.get(`${baseURL}/api/config`)).status(); }
    catch { return 0; }
  }).toBe(200);
  // PostgreSQL keeps the session across a restart; signing out ends it.
  expect((await action('operator.partners')).body.ok).toBe(true);
  await action('auth.signOut');
  expect((await action('operator.partners')).body.code).toBe('operator_required');
  expectNativeBindings((await action('application.status')).body.value.bindings);
  // Native operator challenges are limited to one per minute; keep the actual limit.
  const delay = Math.max(0, signedInAt + 61000 - Date.now());
  await new Promise(resolve => setTimeout(resolve, delay));
  await context.clearCookies();
  await signIn('operator', operatorEmail, market.locales.at(-1)!);
  await page.goto(routes.admin[market.locales.at(-1)!] + '#partners');
  await page.locator('#partners').getByRole('button', { name: copy[market.locales.at(-1)!].readStatus, exact: true }).click();
  await expect(page.locator('#partners')).toContainText(caseRef);
  const persisted = (await action('operator.partners')).body.value.cases.find((item: { caseRef: string }) => item.caseRef === caseRef);
  expect(persisted.status).toBe('contacted');
  expect(persisted.version).toBe(2);
});
