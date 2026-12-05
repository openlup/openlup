- Customer pause commands accept the 61-day preset and can set or extend the
  current pause date. Native retention outcomes include attributed schedule
  and resize events and date edits under the existing reader permissions.

Migration: Apply `20261202180002_subscription_retention.sql` before upgrading
the native subscription command and reminder worker. Existing pause rows and
receipts are preserved. Pause reminders use an end-specific key and continue
to recognize matching legacy evidence. Native save-offer presets are unchanged.
