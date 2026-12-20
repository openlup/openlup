---
kind: feature
audience: npm
---
Set `reconcileChanges: true` on `createPostgresLifecycleMessages` to include
reactivations, checkout bundle edits and stock waits. The worker rechecks
current facts, recipients and applicable delivery controls after binding.
Stage notices marked `reconciled` until send. Use `discardBinding` to clear
temporary renderings after dispatch. Return true from `isObsoleteCapture`
only for a proven stale capture before transport or a changed frozen
recipient after a recorded attempt. The worker suppresses future dispatch
and reports a failure for reconciliation even if the native receipt is
missing. Preserve the capture and transport receipt. An unavailable receipt
read is transient. A still-eligible change with updated facts during
rendering is deferred under its original key.

If a transport keeps separate durable evidence, implement
`hasPriorAttempt(messageKey)` to report a recorded attempt when the native
receipt is missing. Return false for a deferred or unattempted notice.
Throw if evidence is unavailable so the worker can retry before recording
a suppression or policy refusal. A stop after an attempt counts as a
failure for reconciliation, including a recipient change detected after
binding an upcoming reminder. This check leaves native receipts unchanged.

Implement `reconcileAtRiskReceipt` to restore accepted warning receipts without
sending. The worker checks up to 100 unresolved keys per subscription and
cause under lock before applying the day cap. It fails that warning if
the callback throws or the backlog exceeds this bound.

Migration: Existing callers can leave this option unset. Before opting in,
bind these notice kinds and stop any other consumer of stock-wait notices.
