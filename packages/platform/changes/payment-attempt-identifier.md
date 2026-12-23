---
kind: feature
audience: npm
---
Payment adapters receive an `attemptId` in `execute`, new for every attempt.
Copy it to the provider's metadata under `PAYMENT_ATTEMPT_METADATA_KEY`, so that
a payment can be found after a lost reply. It does not prove a payment.

A custom adapter no longer loses a started payment when it reports a next action
the database does not know. The rail uses the handoff instead. A signed payment
event with the adapter's own text in `attemptRef` no longer fails: the exact
payment id finds the attempt.

`selectCheckoutMethodFamily` names the method family a checkout page can show
for an adapter's capture flows.

Compatibility: the new `attemptId` is optional. Existing adapters, stored next
actions and events without a text reference work as before.
