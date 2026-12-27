---
kind: fix
audience: npm
---

Forward `OutboxHandlerExecutionContext` through `composeHandlers`, isolate per-row `markProcessed`, `markFailed`, and `releaseUnprocessed` store errors in the drain loop (reporting them via `markErrors` and `failures` while continuing healthy rows), and discard malformed payloads from `withPayloadSchema` with `outbox_payload_invalid` instead of retrying them.

Migration: `withPayloadSchema` now returns `{ kind: "discard", reason: "outbox_payload_invalid" }` instead of `retry` when schema validation fails, and `OutboxDispatchRunResult` adds optional `markErrors?: number`.
