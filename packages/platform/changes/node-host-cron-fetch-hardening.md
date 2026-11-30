---
kind: fix
---

- `@openlup/platform/composition` hardens the Node host scheduler HTTP compatibility bridge by setting `redirect: "manual"` to refuse 3xx redirects without following, enforcing a default 60-second request timeout, and canceling the response body stream before clearing the timeout timer.
