---
kind: fix
audience: npm
---
A sandbox retry can now bind a method to its current evidence. Return
`methodEvidenceRef` from `readFrozenMandate` or include it in a direct
`NativeRetryRequest`. The neutral starter supplies it for scheduled and
operator retries. A change to that evidence before preparation prevents
dispatch, even when the method reference stays the same.

Apply `20261219231801_subscription_retry_decision.sql` before enabling
this check. Existing integrations that omit the optional field retain
their request shape. Reconcile previously prepared attempts as usual.

Set `freshOperationIds` on the driver or the binding's `retry` options
to restrict new attempts by canonical renewal operation UUID on each run.
An empty set still permits failure propagation and prepared readback.
Omitting it keeps the existing selection.
