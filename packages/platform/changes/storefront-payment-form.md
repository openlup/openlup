---
kind: feature
audience: npm
---

Mount a provider-backed payment form with the experimental `PaymentElementBinding`
and `attachPaymentElement`. The form adds the `submit_payment` and
`reload_payment_form` action anchors and four `payment_form_*` state anchors.
Fixture mode exposes those states under `checkout.payment_form_*`.

Add labels for the new action and state names in exhaustive maps declared with
`satisfies Labels<…>`.
