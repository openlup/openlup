---
kind: feature
---

- Add additive migration `20261207140007_outbox_claim_aggregate_batch.sql` defining `public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer)` (`SECURITY INVOKER`, pinned `pg_catalog, pg_temp` search path, conditional `service_role` execute grant) for bounded single-aggregate outbox claims with per-aggregate ordering and dormant-type preservation.

Migration: Apply `20261207140007_outbox_claim_aggregate_batch.sql` before deploying callers of `public.outbox_claim_aggregate_batch`. Existing `outbox_claim_batch` callers remain unaffected.
