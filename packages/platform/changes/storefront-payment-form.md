---
kind: feature
audience: npm
---

Mount a provider-backed payment form with the experimental `PaymentElementBinding`
and `attachPaymentElement`. The form adds the `submit_payment` and
`reload_payment_form` action anchors. `createFixtureBindings().paymentElement`
scripts four fixture states: `checkout.payment_form_unavailable`,
`checkout.payment_form_loading`, `checkout.payment_form_ready`, and
`checkout.payment_form_failed`.

The `client_action_pending_reload_return` scenario checks that
`settled_after_element_return` captures payment on the existing attempt.
The scenario returns `not_run` if the harness omits that outcome from its capabilities.

Migration: Add labels for the new action and state names in exhaustive maps
declared with `satisfies Labels<…>`.
