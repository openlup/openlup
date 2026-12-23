import { storefrontAnchor, type PaymentElementBinding } from '@openlup/platform/storefront';

/** A provider address that the buyer's page may link: `https:` and no user info, or null. */
export function buyerPaymentAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

/** Browser assets and policy are declared together by the application. */
export interface OwnedPaymentElement {
  readonly modulePath: string;
  readonly csp?: PaymentElementCspDirectives;
}

export interface PaymentElementCspDirectives {
  readonly scriptSrc?: readonly string[];
  readonly styleSrc?: readonly string[];
  readonly frameSrc?: readonly string[];
  readonly childSrc?: readonly string[];
  readonly connectSrc?: readonly string[];
  readonly imgSrc?: readonly string[];
}

export const cardOnlyPaymentElementOptions = Object.freeze({
  paymentMethodOrder: Object.freeze(['card'] as const),
  wallets: Object.freeze({ applePay: 'never' as const, googlePay: 'never' as const }),
});

interface CardElements {
  create(type: 'payment', options: typeof cardOnlyPaymentElementOptions): {
    mount(target: HTMLElement): void;
    unmount?(): void;
  };
}

interface CardElementClient {
  elements(options: { clientSecret: string }): CardElements;
  confirmPayment(options: { elements: CardElements; redirect: 'if_required' }): Promise<{ error?: unknown } | void>;
}

/** Adapts the managed card flow to an application-owned provider loader. */
export function createCardPaymentElementBinding(load: () => CardElementClient | Promise<CardElementClient>): PaymentElementBinding {
  return {
    async mount({ container, payload, onView, onResult }) {
      const client = await load();
      const elements = client.elements({ clientSecret: payload });
      const element = elements.create('payment', cardOnlyPaymentElementOptions);
      const target = document.createElement('div');
      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.textContent = document.documentElement.lang === 'pl' ? 'Zapłać kartą' : 'Pay with card';
      confirm.setAttribute('data-payment-element-confirm', '');
      confirm.setAttribute(storefrontAnchor.attribute.action, storefrontAnchor.action.submit_payment);
      container.replaceChildren(target, confirm);
      element.mount(target);
      const submit = async () => {
        if (confirm.disabled) return;
        confirm.disabled = true;
        try {
          const result = await client.confirmPayment({ elements, redirect: 'if_required' });
          if (!result?.error) { onResult({ kind: 'submitted' }); return; }
        } catch { /* The host classifies an unsuccessful confirmation. */ }
        confirm.disabled = false;
        onResult({ kind: 'failed', code: 'confirmation_failed' });
      };
      confirm.addEventListener('click', submit);
      onView('ready');
      return {
        unmount() {
          confirm.removeEventListener('click', submit);
          target.remove();
          confirm.remove();
          element.unmount?.();
        },
      };
    },
  };
}
