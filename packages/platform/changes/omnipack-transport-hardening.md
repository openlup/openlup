---
kind: fix
---

### Fulfillment HTTP transport hardening

- `@openlup/platform/fulfillment/omnipack` keeps the per-attempt request timeout active while streaming response bodies, enforces a 5 MiB response body byte limit with stream cancellation on overflow or abort, validates product SKUs in `productSync.addProductPack` before URL construction, and applies bounded backoff honoring `Retry-After` on retryable `GET` responses.

- The client now reads a response from the injected `fetchImpl` through `response.body` as a stream. It calls `response.text()` only when `body` is `null`.

Migration: Public signatures and wire contracts are unchanged. A host that
observes response bodies by replacing `text()` on the `Response` its
`fetchImpl` returns no longer sees those reads. Move the observation to the
stream: tee `response.body`, read one branch, and return
`new Response(otherBranch, { status, statusText, headers })`. A test that fakes
an unreadable body through `text()` should fake it with an erroring
`ReadableStream` instead. Hosts that pass `fetch` unchanged need no action.
