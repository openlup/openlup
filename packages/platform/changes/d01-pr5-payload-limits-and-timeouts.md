---
kind: feature
audience: npm
---

Hardens HTTP payload limits, query parsing, and Node HTTP server timeouts across `@openlup/platform`:

- `@openlup/platform/channels/server`: `createChannelWebhookHandler` now responds with HTTP `413` (`code: "BAD_REQUEST"`, `details: { connectorKind, code: "PAYLOAD_TOO_LARGE", reason: "body_too_large" }`) when `deps.readRawBody` throws `WebhookBodyTooLargeError`.
- `@openlup/platform/http`: `parseQuery` and `decorateRequest` now allocate `req.query` with `Object.create(null)` and reject `__proto__`, `constructor`, and `prototype` keys.
- `@openlup/platform/http` & `@openlup/platform/adapter-kit`: `NodeHttpRuntimeOptions` gains optional `serverTimeouts?: { headersTimeoutMs?: number; keepAliveTimeoutMs?: number; requestTimeoutMs?: number }`. `createNodeHttpRuntime` sets `server.headersTimeout = 15_000`, `server.keepAliveTimeout = 5_000`, and derives `server.requestTimeout` from static route deadlines (`durations.{bff,cspReport,bffRouter}` and `maxDurationMs` on `extraEntrypoints`/`pathEntrypoints`/`fallbackPathEntrypoints`) with a `70_000` ms floor when omitted.

Migration: No action required for existing 1.x consumers when `serverTimeouts` is omitted. Callers of `createChannelWebhookHandler` or `readRawBody` that previously relied on HTTP `400` for oversized webhook bodies now receive HTTP `413` with `details.code === "PAYLOAD_TOO_LARGE"`, and callers inspecting `req.query` must not assume `Object.prototype` methods (such as `req.query.hasOwnProperty`). Hosts configuring `durations.scheduled(jobId)` above `60_000` ms must supply `serverTimeouts.requestTimeoutMs` explicitly so Node's `http.Server.requestTimeout` exceeds the scheduled job deadline.
