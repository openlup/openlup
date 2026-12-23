---
kind: feature
audience: npm
---
`runPaymentAdapterConformance` accepts an optional `starter` scenario. It makes
the purchases of the starter offline: a one-time payment, a first subscription
payment of a guest without a provider customer, and the renewal. It reports
every missing fact at once and says what to change.

The payment contract now states who creates the provider's customer: with
`saveForFutureUse` and `clientId` but no `customerRef`, the adapter does.

Compatibility: subjects without the scenario pass and fail as before, and their
`cases` do not change. The report lists them in the new optional
`withoutStarter`.

`readAttempt` of the PostgreSQL payment rail takes an optional third argument, a
connection that the caller already holds.
