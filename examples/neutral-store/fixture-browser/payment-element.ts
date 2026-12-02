import { storefrontAnchor, type PaymentElementBinding } from '@openlup/platform/storefront';
import { createFixtureBindings } from '@openlup/platform/storefront/testing';

const failedMounts = new WeakSet<HTMLElement>();

export const paymentElement: PaymentElementBinding = {
  async mount(input) {
    const [kind, id] = input.payload.split(':', 3);
    const { paymentElement } = createFixtureBindings({
      ...(kind === 'scenario' ? { scenario: id! } : { state: id! }),
      identifierSeed: 'browser', clock: { now: () => 1_800_000_000_000 },
    });
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.textContent = document.documentElement.lang === 'pl' ? 'Zapłać kartą' : 'Pay with card';
    confirm.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.confirm_payment_element);
    confirm.setAttribute('data-payment-element-confirm', '');
    confirm.addEventListener('click', () => {
      confirm.remove();
      paymentElement.report({ kind: 'submitted' });
    });
    const handle = await paymentElement.binding.mount({
      ...input,
      onView(view) {
        input.container.replaceChildren(...(view === 'ready' ? [confirm] : []));
        input.onView(view);
      },
    });
    const mountPoint = input.container.parentElement;
    if (mountPoint && id === 'checkout.payment_element_load_failed') {
      if (failedMounts.has(mountPoint)) paymentElement.show('ready');
      else failedMounts.add(mountPoint);
    }
    return {
      unmount() {
        handle.unmount();
        confirm.remove();
      },
    };
  },
};
