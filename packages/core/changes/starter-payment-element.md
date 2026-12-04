- The starter can mount a store-owned payment form and retry a failed load. Provider callbacks report the buyer's action. The order status comes from the payment authority.
- The payment rail accepts `csp` as an object whose directive values are arrays
  of HTTPS hosts. Startup refuses other shapes with `starter_csp_source_invalid`.
  Omit `csp` to use the default policy.
- Fixture mode uses `createFixtureBindings().paymentElement` for embedded payment forms, including card retry on the existing attempt. It removes the `starter_fixture_card_element_required` refusal. The store replaces provider confirmation errors with its generic refusal text.
- `client_action_pending_reload_return` checks settlement of the existing attempt through `settled_after_element_return`. The scenario returns `not_run` if the harness omits that outcome from its capabilities.
- Run the starter's `build:fixture` script before starting the fixture host. The fixture
  payment module builds separately from `dist`. Fixture mode can serve the
  default client build or a built client directory supplied with `--static-root`.

Migration: replace a pristine `owned/payment-rail.ts` with the new template. A store without that file keeps working without an embedded payment form until it adds one. Keep custom rail composition and optionally add `ownedPaymentElement` with a same-origin `modulePath` and the provider's `csp` sources. That browser module exports `paymentElement`, a `PaymentElementBinding`. Replace global-based browser integrations with the module. Startup refuses invalid module paths or CSP sources. No database or installed-policy step.

The starter now manages `vite.config.ts`. A differing local file triggers an upgrade conflict before any write. Move the local file aside, rerun the upgrade plan and apply, then reconcile your settings with the installed configuration.

For custom checkout markup and tests, use the `submit_payment` and `reload_payment_form` actions and the `payment_form_unavailable`, `payment_form_loading`, `payment_form_ready` and `payment_form_failed` states from `storefrontAnchor`. Fixture addresses use the same state names with the `checkout.` prefix.
Add labels for these names to exhaustive label maps declared with `satisfies Labels<…>`.
