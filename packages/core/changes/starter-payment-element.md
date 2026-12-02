- The starter can mount a store-owned payment element and retry a failed load. Provider callbacks report the buyer's action. The order status comes from the payment authority.
- Fixture mode offers embedded payment views, including a card retry on the existing attempt and a reload-and-return scenario.

Migration: use the new `owned/payment-rail.ts` template for missing or pristine copies. Keep custom rail composition and optionally add `ownedPaymentElement` with a same-origin `modulePath` and the provider's `csp` sources. That browser module exports `paymentElement`, a `PaymentElementBinding`. Replace global-based browser integrations with the module. Startup refuses invalid module paths or CSP sources. No database or installed-policy step.
