import { storefrontAnchor } from '@openlup/platform/storefront';

const { action, field } = storefrontAnchor;
const fieldTarget = value => ({ attribute: 'field', value });
const interactionOptions = { timeoutMs: 5_000 };
const settle = { ...interactionOptions, quietMs: 100 };

export const commandMatchers = {
  create: { method: 'POST', path: '/api/actions/checkout.create' },
  read: ({ method, path }) => method === 'POST' && [
    '/api/actions/checkout.continuation', '/api/actions/checkout.read', '/api/actions/checkout.payment',
  ].includes(path),
};
export const keyHeader = 'idempotency-key';

export async function arrangeCheckout({ buyer, page }, fixtureAddress, checkWidth) {
  await page.navigate(fixtureAddress);
  await checkWidth();
  if (!await page.perform({ attribute: 'action', value: action.proceed_to_checkout }, interactionOptions)) {
    throw new Error('Checkout link unavailable');
  }
  await checkWidth();
  for (const [target, value] of [
    [fieldTarget(field.email), buyer.email],
    [{ locator: '#first-name' }, buyer.first_name],
    [fieldTarget(field.last_name), buyer.last_name],
  ]) {
    if (!await page.fill(target, value, interactionOptions)) throw new Error('Buyer detail field unavailable');
  }
  await page.settled(settle);
  if (!await page.perform({ locator: '#review-order' }, interactionOptions)) throw new Error('Review button unavailable');
  await page.settled(settle);
  const consent = fieldTarget(field.terms_accepted);
  if (!await page.fill(consent, true, interactionOptions)) throw new Error('Terms checkbox unavailable');
  await page.settled(settle);
  if (!await page.fill(consent, true, interactionOptions)) throw new Error('Terms checkbox unavailable after review settled');
  await checkWidth();
}
