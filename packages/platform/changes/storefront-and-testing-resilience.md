---
kind: fix
audience: npm
---

Harden storefront purchase continuation, page-handle testing and starter client resilience:

- `createPurchaseContinuation().startOver()` now resets `settled` only after the terminal or restart transition succeeds, keeping a settled purchase protected if `startOver()` fails or does not reach a terminal state.
- `createPageHandle().settled()` cancels its polling loop on timeout or teardown, and `createPageHandle().intercept()` detaches request listeners if `page.route()` rejects.
- `createPageHandle().settled()` counts a blocked or withheld request as finished once the handle aborts it, even if the browser emits neither `requestfinished` nor `requestfailed`. This avoids a spurious `storefront_page_settle_timeout`.
- The neutral starter client catches rejected promises in async form and button handlers, applies a default 15 s request timeout (composable with an optional caller `AbortSignal`) on configuration fetches, renders an actionable fallback on startup or route render failure, and disposes quote-acceptance expiry timers on view unmount.
