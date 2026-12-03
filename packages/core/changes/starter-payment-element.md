- The starter can mount a store-owned payment form and retry a failed load. Provider callbacks report the buyer's action. The order status comes from the payment authority.
- Fixture mode offers embedded payment forms, including a card retry on the existing attempt and a reload-and-return scenario. The payment form uses the `submit_payment` and `reload_payment_form` action anchors.

Migration: use the new `owned/payment-rail.ts` template for missing or pristine copies. Keep custom rail composition and optionally add `ownedPaymentElement` with a same-origin `modulePath` and the provider's `csp` sources. That browser module exports `paymentElement`, a `PaymentElementBinding`. Replace global-based browser integrations with the module. Startup refuses invalid module paths or CSP sources. No database or installed-policy step.

For custom checkout markup and tests, use the `submit_payment` and `reload_payment_form` actions and the `payment_form_unavailable`, `payment_form_loading`, `payment_form_ready` and `payment_form_failed` states from `storefrontAnchor`. Fixture addresses use the same state names with the `checkout.` prefix.
