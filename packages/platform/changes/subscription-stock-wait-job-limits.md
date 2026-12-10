---
kind: fix
---

- Bound native renewal stock-wait selection and stale-case cleanup by the
  configured batch size on each pass. A busy wait is left eligible for a later
  run so other stock waits and normal due renewals can progress.

Migration: Apply `20261207140005_subscription_stock_wait_job_limits.sql` before
starting the updated native subscription job.
