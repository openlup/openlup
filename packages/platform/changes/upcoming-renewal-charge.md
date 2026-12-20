---
kind: feature
audience: npm
---
`createPostgresLifecycleMessages` can include the next renewal's items,
cadence, shipping, discount, tax status and prior paid renewal in
`payload.upcomingCharge`. Obsolete or blocked reminders are suppressed.

Migration: Set `requireUpcomingCharge` to opt in. Existing hosts retain
their current payload by default. Hosts with immutable captures can supply
`isObsoleteCapture` to classify a proven pre-send mismatch during binding.
With no prior receipt this permanently suppresses only that reminder source.
