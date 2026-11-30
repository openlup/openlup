---
kind: action_required
---

- Native fulfillment dispatch can send marked parcels using their verified frozen contact and provider selection. On scoped contention, roll back and retry, and expect later contended list entries to be skipped for the current batch.
- Worker recovery validates the original provider acceptance and ACK keys before recording evidence, including after parcel contact is scrubbed.

Migration: Apply the complete platform migration chain through `20261129160020_fulfillment_verified_dispatch.sql` before restarting native fulfillment consumers. To branch on a retryable dispatch refusal, check `'refusal' in result && result.refusal?.reason === "destination_busy"` on the worker result; `result.refusal.retryable` is then `true`.
