---
kind: fix
audience: npm
---
When the previous payment attempt needs reconciliation, a replacement
payment method can no longer trigger a new recovery schedule. Both token
redemption and a method webhook return `scheduled=false` with
`recovery_reconciliation_required` from the recorded-method scheduler. Check
the original attempt with the provider before retrying. A saved method alone
does not confirm the payment outcome. A net-priced renewal returns
`scheduled=false` with `recovery_manual_review` and records no retry schedule,
because its retry is always manual.

Every `reconcile` result of `subscription_retry_decision` now carries a
`reconcileReason`: `prepared`, `payment_outcome_unconfirmed`,
`failure_evidence_inconsistent`, `attempt_history_gap`, `legacy_carrier` or
`refused_method_unknown`. Routing is unchanged. The operator payment-failed
notice is sent for `attempt_history_gap`, `legacy_carrier` and
`refused_method_unknown` when no success evidence exists. No customer
payment-failed notice is sent for any reconcile cause.

Apply `20261219231802_recovery_reconciliation_guard.sql` and
`20261219231804_retry_reconcile_reason.sql` before relying on these refusals.
The migrations preserve existing schedules and method bindings. Continue
reconciling attempts already in flight.
