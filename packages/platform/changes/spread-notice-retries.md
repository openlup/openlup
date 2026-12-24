---
kind: feature
audience: npm
---
`createPostgresLifecycleMessages` accepts an optional `spreadRetries`, together
with `reconcileChanges` and `hasPriorAttempt`. An event, reminder or stock notice
that used up its attempts is then tried once a day until it is 30 days old or the
transport has evidence of it. A warning about a missing payment method waits
longer after each failure, at most 6 hours, and the other warnings get its place.
The order of the notices is new in each run, so that one that always fails does
not keep the first place in a small batch. Without the option the order and the
final attempt limit stay as they were.
