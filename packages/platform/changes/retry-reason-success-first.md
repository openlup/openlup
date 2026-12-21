---
kind: fix
audience: npm
---
`subscription_retry_decision` now returns `reconcileReason`
`payment_outcome_unconfirmed` instead of `attempt_history_gap` or
`legacy_carrier` when the settlement intent has verified `payment.succeeded`
evidence or a capture awaiting review. Routing is unchanged. The operator
payment-failed notice is therefore no longer sent while a successful payment
may exist. Reconcile that payment with the provider before any retry.

The starter's `recoverSubscriptionPayment` now requests recovery details and
returns `support` for a `review_required` phase, so a reconcile obligation
never shows the authorized-retry text.

Apply `20261219231806_retry_reason_success_first.sql` before relying on the
changed reason.
