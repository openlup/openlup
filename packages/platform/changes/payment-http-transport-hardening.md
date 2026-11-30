---
kind: fix
---

- Hardened outbound payment HTTP transport to keep the request timeout active through response body consumption, set `redirect: "manual"` and reject `3xx` redirects without following them, and enforce streaming byte limits on response and failure bodies (1 MiB for JSON responses and 16 KiB for error diagnostics).
