---
kind: fix
---

- Native renewal retry scheduling shares one bounded batch between due retries, prepared-attempt readbacks and retained failure handoffs. If the batch has fewer slots than eligible work types, the leading type rotates across runs. A readback is reserved for its exact generation and provider attempts are correlated to the stored request before observation. The neutral starter's opt-in renewal diagnostics distinguish stalled work from an idle or disabled run without exposing provider payloads.

Migration: Apply the new native subscription retry queue forward before starting the updated renewal worker. Existing payment, retry and recovery receipts are unchanged. An older worker can still use the migrated schema after rollback.
