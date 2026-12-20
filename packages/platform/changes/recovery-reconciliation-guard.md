---
kind: fix
audience: npm
---
When the previous payment attempt needs reconciliation, a replacement
payment method can no longer trigger a new recovery schedule. Both token
redemption and a method webhook return `scheduled=false` with
`recovery_not_ready` from the recorded-method scheduler. Check the original
attempt with the provider before retrying. A saved method alone does not
confirm the payment outcome.

Apply `20261219231802_recovery_reconciliation_guard.sql` before relying on
this refusal. The migration preserves existing schedules and method bindings.
Continue reconciling attempts already in flight.
