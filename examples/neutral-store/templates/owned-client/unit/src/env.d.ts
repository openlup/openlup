declare module '*.css';

declare module 'openlup-store-payment-element' {
  export const paymentElement: import('@openlup/platform/storefront').PaymentElementBinding | undefined;
}
