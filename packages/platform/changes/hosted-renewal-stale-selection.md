---
kind: fix
---

- Refuse a stale hosted renewal selection before any write. `HostedRenewalDue`
  gains the optional `retryAttempt`: the retry generation the due reader
  selected (`0` for a term's first attempt, `N` for a selection whose rung-`N`
  retry is due). When it is present, `executeRenewalCycle` and
  `recordRenewalPreflightBlock` compare it with the cycle snapshot's
  `retryAttempt` right after `buildCycleSnapshots` and, on any mismatch, return
  `skipped` with the new exported reason `RENEWAL_SELECTION_STALE_REASON`
  (`renewal_selection_stale`) before creating an order, reserving stock,
  creating an intent, preparing an attempt or recording a failure. This
  closes a window in which a provider decline applied between due selection and
  the snapshot read advanced the generation and let the mechanism prepare the
  next dunning rung before its `next_retry_at`. The result carries the current
  `retryAttempt` and no cycle, order or intent ids; the next due selection reads
  the cycle at its current generation.

Migration: None required; the field is optional and additive, so a due reader
that omits it keeps the previous behavior without the guard. A hosted due reader
that selects `retry_scheduled` cycles should set `retryAttempt` to the cycle's
`retry_attempt` from the same read that selected the row (omit the field rather
than passing `null`, which always refuses), and treat
`renewal_selection_stale` as an expected non-error skip (no failure record, no
quarantine). No SQL migration.
