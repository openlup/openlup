---
kind: fix
---

- Refuse stale subscription pause lifecycle requests before they can put a
  newer transition behind recorded pause history. Native command and save-offer
  callers receive `subscription_command_stale_request_clock`. Successful
  idempotent retries still return the stored result.
