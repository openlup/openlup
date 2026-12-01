declare module '*.css';

interface PaymentElementInstance {
  mount(target: HTMLElement): void;
  unmount?(): void;
}

interface PaymentElementsGroup {
  create(
    type: 'payment',
    options: {
      paymentMethodOrder: readonly ['card'];
      wallets: { applePay: 'never'; googlePay: 'never' };
    },
  ): PaymentElementInstance;
}

interface PaymentElementClient {
  elements(options: { clientSecret: string }): PaymentElementsGroup;
  confirmPayment(options: {
    elements: PaymentElementsGroup;
    redirect: 'if_required';
  }): Promise<{ error?: { message?: string } } | void>;
}

interface Window {
  /** Injectable browser seam for hosted card Payment Element or offline E2E harness. */
  __openlupPaymentElement?: () => PaymentElementClient | Promise<PaymentElementClient>;
}
