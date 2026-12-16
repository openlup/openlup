---
kind: fix
audience: npm
---
Settlement reads now require an active activation record before counting a
subscription purchase. They reject malformed typed refund evidence and include
verified native sandbox renewals in test reports. Repeat affected reads to
refresh saved totals.

Migration: Grant the dedicated reporting role read access to
`subscription_renewal_outcomes` before updating the reader. No schema change
is required.
