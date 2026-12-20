---
kind: feature
audience: npm
---
Set `reconcileChanges: true` on `createPostgresLifecycleMessages` to include
reactivations, checkout bundle edits and stock waits. The worker rechecks
current facts, recipients and applicable delivery controls after binding.
Stage notices marked `reconciled` until send. Use `discardBinding` to clear
temporary renderings after dispatch and `isObsoleteCapture` only for a
proven stale capture before transport. A still-eligible change with updated
facts is deferred under its original key.

Migration: Existing callers can leave this option unset. Before opting in,
bind these notice kinds and stop any other consumer of stock-wait notices.
