---
kind: feature
audience: npm
---
`createPostgresLifecycleMessages` accepts an optional `requireEnrollmentTerms`,
together with `reconcileChanges`. The confirmation of a new subscription then
waits for the renewal terms without using an attempt or a place in the batch, and
`run()` reports `waitingForTerms`. The payload gains `enrollmentCharge`, the next
charge from the estimate that serves the reminder, or `null`. The reminder's
charge gains `regularCadenceDays` beside `regularAmountMinor`. Without the option
nothing else changes. The Resend status reader now removes the API key from a
provider's error text.
