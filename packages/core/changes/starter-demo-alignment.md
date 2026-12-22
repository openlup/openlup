---
kind: feature
audience: npm
---
When `purchase.deliveryAlignment` is set to `auto_align` before the first
`./lifecycle up`, the local demo installer changes the new database from
`off` to `auto_align`. Wait until setup finishes before explicitly selecting
`off`. During creation that value looks the same as the migration default.

Migration: Existing stores require no changes. On restart, including after
an interrupted first setup, the installer preserves the mode. For an opted-in
store, check `deliveryAlignment` in the progress output and confirm it with
`SELECT public.subscription_delivery_alignment_get_mode()` on the intended
database. Ask the operator to verify renewal admission and review paid
history and outstanding deliveries before enabling automatic alignment.
