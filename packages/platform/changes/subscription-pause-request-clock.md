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

Migration: Update exhaustive refusal handlers and custom response mappings for
the widened unions. The declaration excerpts below show the changed members.

- In `@openlup/platform/subscriptions/contracts`, `SubscriptionCommandRefusal`
  previously declared `reason` as an inline union. The declaration now uses
  `reason: SubscriptionCommandRefusalCode`, and the subpath exports that type.
  In that type and in the `SubscriptionCommandRefusal.reason` declarations in
  `@openlup/platform/account-support` and `@openlup/platform/account-support/contracts`,
  `"subscription_command_invalid_input" | "subscription_command_pause_date_forbidden"`
  becomes `"subscription_command_invalid_input" | "subscription_command_stale_request_clock" | "subscription_command_pause_date_forbidden"`.
  Map `subscription_command_stale_request_clock` as the stale-clock refusal
  for native subscription commands and pause save offers.
- In the account-support root, `/contracts` and `/postgres` exports,
  `OperatorSubscriptionRefusal` changes from
  `"payment_blocked" | "invalid_transition"` to
  `"payment_blocked" | "invalid_pause_request_clock" | "invalid_transition"`.
  Map `invalid_pause_request_clock` as the delegated clock refusal for
  operator subscription actions.
- For direct managed self-service SQL, map the released code
  `customer_self_service_invalid_pause_request_clock` for stale or infinite
  request clocks.
