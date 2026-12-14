---
kind: fix
---

- Escalate crashed or structurally unrecoverable prepared retry attempts past
  the configured timeout out of the 30-second readback loop with an explicit
  actionable status (`prepared_timeout_escalated`) and callback alert, while
  preserving `prepared` as an irreversible dispatch fence.
- Bound stock-wait candidate selection and stale-case cleanup cursor scans with
  `LIMIT`, and restrict scheduled renewal provider method loading to due
  subscriptions and active retry/stock-wait obligations.

Migration: Apply `20261207140006_subscription_retry_prepared_escalation_and_stock_wait_bounds.sql`
before starting the updated native subscription job.
