# Changelog

## [Unreleased]

## [1.23.0]

- Publishable on the npm `latest` dist-tag as `1.23.0`, from tag
  `openlup-outbox-v1.23.0`.
- Outbox keeps the runtime, exports, and SQL from `1.22.0`, with `@openlup/core` pinned to `1.23.0`.

## [1.22.0]

- Publishable on the npm `latest` dist-tag as `1.22.0`, from tag
  `openlup-outbox-v1.22.0`.

Forward `OutboxHandlerExecutionContext` through `composeHandlers`, isolate per-row `markProcessed`, `markFailed`, and `releaseUnprocessed` store errors in the drain loop (reporting them via `markErrors` and `failures` while continuing healthy rows), and discard malformed payloads from `withPayloadSchema` with `outbox_payload_invalid` instead of retrying them.

Migration: `withPayloadSchema` now returns `{ kind: "discard", reason: "outbox_payload_invalid" }` instead of `retry` when schema validation fails, and `OutboxDispatchRunResult` adds optional `markErrors?: number`.

## [1.21.0]

- Publishable on the npm `latest` dist-tag as `1.21.0`, from tag
  `openlup-outbox-v1.21.0`.
- Outbox keeps the runtime, exports, and SQL from `1.14.0`, with `@openlup/core` pinned to `1.21.0`.
