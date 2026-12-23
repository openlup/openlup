---
kind: feature
audience: npm
---
`createPostgresLifecycleMessages` and `createPostgresSubscriptionWinback` accept
an optional `skipSubscription`. Return `true` to leave the customer messages of a
subscription for another worker, for example when two stores share one database.
Nothing is written for a skipped message, except that a claimed payment message
uses one attempt. Without the option nothing changes.
