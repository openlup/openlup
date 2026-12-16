# Changelog

## [Unreleased]

## [1.14.0]

- Publishable on the npm `latest` dist-tag as `1.14.0`, from tag
  `openlup-outbox-v1.14.0`.

- Add experimental `AggregateOutboxStore`, `OutboxBatchClaimOutcome`, `runImmediateAggregateDrain`, `createPostgresAggregateOutboxStore`, `resolvePostgresOutboxSchemaVersion`, and `POSTGRES_OUTBOX_AGGREGATE_SCHEMA` on `@openlup/outbox` and `@openlup/outbox/postgres` backed by canonical SQL migration `sql/0003_outbox_claim_aggregate_batch.sql`, leaving `OutboxStore`, `createPostgresOutboxStore`, and `POSTGRES_OUTBOX_SCHEMA` unchanged for 1.x compatibility.
- Support optional atomic `admitAndClaimAggregateBatch` in `runImmediateAggregateDrain` so pause/identity verification and batch claiming share one committed transaction before handler I/O without wrapping self-fenced immediate drains in an outer job lease, and require a single shared composed handler registry across scheduled and immediate drains.

Migration: Apply `sql/0003_outbox_claim_aggregate_batch.sql` before calling `createPostgresAggregateOutboxStore` or `runImmediateAggregateDrain`. Existing `OutboxStore`, `createPostgresOutboxStore`, and `POSTGRES_OUTBOX_SCHEMA` callers require no schema changes until adopting aggregate-scoped immediate drains.

- Add `@experimental` per-run immutable runtime configuration resolution (`resolveOutboxRunConfig`, `resolveImmediateRunConfig`), `maxEventsPerRun` total-run cap (preserving `batchSize` strictly per batch), `configRevision` telemetry, and `OutboxFactoryPorts.checkBatchAdmission` per-batch admission gating to `@openlup/outbox`.

- Fix `@openlup/outbox` `runImmediateAggregateDrain` to invoke `store.admitAndClaimAggregateBatch` as a bound method preserving `this`, and update `runOutboxDrainLoop` to count terminal `status === "discarded"` outcomes as progress so subsequent aggregate events keep draining across underfull batches.

Migration: None required.

## [1.13.0]

- Publishable on the npm `latest` dist-tag as `1.13.0`, from tag
  `openlup-outbox-v1.13.0`.
- Ships the same runtime exports and SQL schema as `1.12.0`.

Migration: None required; install or upgrade alongside `@openlup/core@1.13.0` and `@openlup/platform@1.13.0`.

## [1.12.0]

- Publishable on the npm `latest` dist-tag as `1.12.0`, from tag
  `openlup-outbox-v1.12.0`.
