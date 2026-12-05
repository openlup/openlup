import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPageHandle } from '@openlup/platform/storefront/testing';
import { arrangeCheckout } from './storefront-adapter.js';

test('checkout arrangement reaches review and accepts consent through the installed page handle', async () => {
  const steps = [];
  const origin = 'http://fixture.example.test';
  const address = '/api/fixtures/scenario/reload_pending_attempt';
  const buyer = { email: 'buyer@example.test', first_name: 'Test', last_name: 'Buyer' };
  const handle = createPageHandle({
    goto: async url => steps.push(['navigate', url]),
    locator: selector => ({
      first: () => ({
        waitFor: async ({ timeout }) => assert.equal(timeout, 5_000),
        isEnabled: async () => true,
        click: async () => steps.push(['click', selector]),
        fill: async value => steps.push(['fill', selector, value]),
        setChecked: async value => steps.push(['check', selector, value]),
      }),
    }),
  }, { origin });
  const page = { ...handle, settled: async () => steps.push(['settle']) };
  const checkWidth = async () => steps.push(['width']);

  await arrangeCheckout({ buyer, page }, address, checkWidth);

  assert.deepEqual(steps, [
    ['navigate', `${origin}${address}`],
    ['width'],
    ['click', '[data-openlup-action="proceed_to_checkout"]'],
    ['width'],
    ['fill', '[data-openlup-field="email"]', buyer.email],
    ['fill', '#first-name', buyer.first_name],
    ['fill', '[data-openlup-field="last_name"]', buyer.last_name],
    ['settle'],
    ['click', '#review-order'],
    ['settle'],
    ['check', '[data-openlup-field="terms_accepted"]', true],
    ['settle'],
    ['check', '[data-openlup-field="terms_accepted"]', true],
    ['width'],
  ]);
});
