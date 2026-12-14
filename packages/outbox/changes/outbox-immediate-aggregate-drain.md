---
kind: feature
---

- Add experimental `AggregateOutboxStore`, `runImmediateAggregateDrain`, and `POSTGRES_OUTBOX_AGGREGATE_SCHEMA` on `@openlup/outbox` and `@openlup/outbox/postgres` backed by canonical SQL migration `sql/0003_outbox_claim_aggregate_batch.sql`, leaving existing `OutboxStore` and `POSTGRES_OUTBOX_SCHEMA` unchanged.
- Support optional batch-boundary `checkBatchAdmission` gates in `runImmediateAggregateDrain` without holding transactions across handler I/O or wrapping self-fenced immediate drains in an outer job lease.

Migration: Apply `sql/0003_outbox_claim_aggregate_batch.sql` before calling `claimAggregateBatch` or `runImmediateAggregateDrain`. Existing `OutboxStore` callers and `POSTGRES_OUTBOX_SCHEMA` checks require no schema changes until adopting aggregate-scoped immediate drains.
