import type { Page } from '@playwright/test';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { cardOnlyPaymentElementOptions, createCardPaymentElementBinding } from '../shared/payment-element.ts';

export const offlineCardModule = '/assets/offline-card-payment.js';

function loadOfflineCard(): Awaited<ReturnType<Parameters<typeof createCardPaymentElementBinding>[0]>> {
  return {
    elements({ clientSecret }) {
      if (!clientSecret) throw new Error('test handoff missing');
      return {
        create(type, options) {
          if (type !== 'payment') throw new Error('test element type invalid');
          return {
            mount(container) {
              const box = document.createElement('div');
              box.setAttribute('data-stub-card-element', 'mounted');
              box.setAttribute('data-card-options', JSON.stringify(options));
              box.textContent = 'Card input ready';
              container.replaceChildren(box);
            },
          };
        },
      };
    },
    async confirmPayment({ redirect }) {
      return redirect === 'if_required' ? {} : { error: true };
    },
  };
}

export async function bindOfflineCardElement(page: Page): Promise<() => number> {
  const options = JSON.stringify(cardOnlyPaymentElementOptions);
  let requests = 0;
  await page.route('**' + offlineCardModule, route => {
    requests += 1;
    return route.fulfill({
      contentType: 'text/javascript',
      body: `const storefrontAnchor = ${JSON.stringify(storefrontAnchor)};
const cardOnlyPaymentElementOptions = ${options};
const createBinding = (${createCardPaymentElementBinding.toString()});
export const paymentElement = createBinding((${loadOfflineCard.toString()}));`,
    });
  });
  return () => requests;
}
