---
kind: fix
---

- Refuse stale subscription pause lifecycle requests before they can put a
  newer transition behind pause history. Only finite history at or before the
  database transaction clock sets the floor. Native command and save-offer
  callers receive `subscription_command_stale_request_clock`. Successful
  idempotent retries still return the stored result. Expired-dunning token
  redemption keeps its existing behavior.
