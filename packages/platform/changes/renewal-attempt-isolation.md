---
kind: fix
audience: npm
---

- Keep an open payer session from authorizing a second charge on the same renewal cycle. Exclude failed payer sessions from automatic retry decisions. Apply native PostgreSQL migration `20261227140007_renewal_attempt_isolation.sql`. Reconcile the open session before retrying. Use the separate payment method setup flow for customer repairs. Existing retry dates and active subscriptions stay in place.
