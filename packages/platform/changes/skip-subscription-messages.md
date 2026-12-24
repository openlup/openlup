---
kind: feature
audience: npm
---
The native subscription binding, the native retry driver,
`createPostgresSubscriptionAutoResume`, `createPostgresLifecycleMessages` and
`createPostgresSubscriptionWinback` accept an optional `skipSubscription`. Return
`true` to leave a subscription for another worker, for example when two stores
share one database. A skipped subscription is not charged, read back, resumed or
messaged, uses no attempt and takes no place in the batch. A job looks past at
most 500 skipped rows, except in the scan for renewals at risk. The automatic resume and the
messages need a second session from `withSession` for this. The win-back planner
still records its plan, and messages for operators are not skipped. Without the
option nothing changes.
