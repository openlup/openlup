---
kind: feature
---

- Add experimental `AggregateOutboxStore`, `OutboxBatchClaimOutcome`, `runImmediateAggregateDrain`, `createPostgresAggregateOutboxStore`, `resolvePostgresOutboxSchemaVersion`, and `POSTGRES_OUTBOX_AGGREGATE_SCHEMA` on `@openlup/outbox` and `@openlup/outbox/postgres` backed by canonical SQL migration `sql/0003_outbox_claim_aggregate_batch.sql`, leaving `OutboxStore`, `createPostgresOutboxStore`, and `POSTGRES_OUTBOX_SCHEMA` unchanged for 1.x compatibility.
- Support optional atomic `admitAndClaimAggregateBatch` in `runImmediateAggregateDrain` so pause/identity verification and batch claiming share one committed transaction before handler I/O without wrapping self-fenced immediate drains in an outer job lease, and require a single shared composed handler registry across scheduled and immediate drains.

Migration: Apply `sql/0003_outbox_claim_aggregate_batch.sql` before calling `createPostgresAggregateOutboxStore` or `runImmediateAggregateDrain`. Existing `OutboxStore`, `createPostgresOutboxStore`, and `POSTGRES_OUTBOX_SCHEMA` callers require no schema changes until adopting aggregate-scoped immediate drains.
