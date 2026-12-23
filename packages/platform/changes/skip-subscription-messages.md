---
kind: feature
audience: npm
---
`createPostgresLifecycleMessages` and `createPostgresSubscriptionWinback` accept
an optional `skipSubscription`. Return `true` to leave the customer messages of a
subscription for another worker, for example when two stores share one database.
A skipped message gets no text and no receipt. A claimed payment message uses one
attempt, and the win-back planner still records its plan. Messages for operators
are not skipped. Without the option nothing changes.
