---
kind: fix
---

- Refuse stale subscription pause lifecycle requests before they can put a
  newer transition behind pause history. The clock check runs after locking and
  replay and before recovery cleanup or lifecycle writes. History sets the floor
  only if both timestamps are finite and its effective time is at or before the
  database transaction clock. Native commands and pause save offers report
  `subscription_command_stale_request_clock`. Managed self-service SQL reports
  `customer_self_service_invalid_pause_request_clock` for stale or infinite
  clocks. Explicit SQL `NULL` keeps the entry point's existing validation, such
  as `subscription_command_invalid_input` for native commands and
  `customer_self_service_invalid_pause_resume_mode` for managed date edits.
  Operator SQL defaults `NULL` to transaction time and returns
  `invalid_pause_request_clock` for delegated stale requests. Successful retries
  return the stored result, and expired-dunning token redemption uses the
  database transaction clock.
