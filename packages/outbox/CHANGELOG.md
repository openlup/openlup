# Changelog

## [Unreleased]

## [1.5.1]

- Publishable on the npm `latest` dist-tag as `1.5.1`, from tag
  `openlup-outbox-v1.5.1`.

- The package README now opens with what the outbox gives your application, summarizes the 1.5.0 changes, and has a sharper npm description and keywords. No code, API or schema changes.

## [1.5.0]

- Publishable on the npm `latest` dist-tag as `1.5.0`, from tag
  `openlup-outbox-v1.5.0`.

## [1.4.0]

- Publishable on the npm `latest` dist-tag as `1.4.0`, from tag
  `openlup-outbox-v1.4.0`.

- `composeIndependentHandlers` composes same-event destinations with separate durable receipts, bounded concurrency, deterministic outcomes and an explicit acknowledgement metadata projection.

Adds `sql/0002_outbox_active_partial_indexes.sql` to
`@openlup/outbox` (registered in `sql/manifest.json`) with three partial indexes
scoped to active `public.outbox_events` rows (`pending`, `processing`, `failed`).

Migration: apply `sql/0002_outbox_active_partial_indexes.sql` after
`sql/0001_outbox.sql`. The migration is additive and idempotent
(`CREATE INDEX IF NOT EXISTS`).
