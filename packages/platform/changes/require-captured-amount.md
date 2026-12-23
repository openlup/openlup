---
kind: action_required
audience: npm
---
### Managed SQL: a captured amount before an order is marked paid

On the managed SQL chain, a successful payment result that names a provider
event now needs a positive amount on that event, equal to the payment intent.
Before, an event without an amount, or with the amount zero, was accepted. The
native chain already has this rule.

Without the amount, `commerce_payment_control_apply_result` refuses with
`payment_control_result_success_evidence_required`. The order and the payment
intent stay unpaid, and the event stays `received` for review. A different
amount still refuses with `payment_control_result_amount_mismatch`. A result
that was already completed still replays, and results without an event, such as
reconciliation, are unchanged.

Migration: Apply `supabase/migrations/20261219231825_require_captured_amount.sql`
on managed PostgreSQL. If your own code calls
`commerce_payment_control_ingest_event` for a successful payment, pass the
captured amount as `p_amount_cents`. A stored event does not gain an amount when
it is sent again; settle such a payment through reconciliation. There is no
setting that keeps the earlier behavior.
