---
kind: fix
---

- Fix `@openlup/outbox` `runImmediateAggregateDrain` to invoke `store.admitAndClaimAggregateBatch` as a bound method preserving `this`, and update `runOutboxDrainLoop` to count terminal `status === "discarded"` outcomes as progress so subsequent aggregate events keep draining across underfull batches.

Migration: None required.
