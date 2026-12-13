import { storefrontAnchor, type PaymentElementBinding, type PaymentElementView } from '@openlup/platform/storefront';

const failedMounts = new WeakSet<HTMLElement>();

const INITIAL_VIEWS = new Map<string, PaymentElementView>([
  ['checkout.payment_form_unavailable', 'unavailable'],
  ['checkout.payment_form_loading', 'loading'],
  ['checkout.payment_form_ready', 'ready'],
  ['checkout.payment_form_failed', 'load_failed'],
]);

function resolveInitialView(id: string | undefined): PaymentElementView {
  return (id ? INITIAL_VIEWS.get(id) : undefined) ?? 'ready';
}

export const paymentElement: PaymentElementBinding = {
  async mount(input) {
    const [, id] = input.payload.split(':', 3);
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.textContent = document.documentElement.lang === 'pl' ? 'Zapłać kartą' : 'Pay with card';
    confirm.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.submit_payment);
    confirm.setAttribute('data-payment-element-confirm', '');
    confirm.setAttribute('data-fixture-origin', 'fixture.invalid');

    let active = true;
    const render = (view: PaymentElementView) => {
      if (!active) return;
      input.container.replaceChildren(...(view === 'ready' ? [confirm] : []));
      input.onView(view);
    };

    confirm.addEventListener('click', () => {
      confirm.remove();
      if (active) input.onResult({ kind: 'submitted' });
    });

    const mountPoint = input.container.parentElement;
    let initialView = resolveInitialView(id);
    if (mountPoint && id === 'checkout.payment_form_failed') {
      if (failedMounts.has(mountPoint)) initialView = 'ready';
      else failedMounts.add(mountPoint);
    }
    render(initialView);

    return {
      unmount() {
        active = false;
        confirm.remove();
      },
    };
  },
};
