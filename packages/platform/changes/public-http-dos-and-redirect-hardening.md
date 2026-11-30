---
kind: fix
---

- `@openlup/platform/communications` enforces a 256 KiB streaming raw-body limit in the auth send-email hook and rejects oversized payloads with HTTP `413` before signature verification.
- `@openlup/platform/http` collapses multiple leading slashes on redirect normalization so protocol-relative `Location: //` redirects cannot be emitted, and guards cookie parsing against malformed percent-encoding (`URIError`) and prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
- `api/csp-report.ts` bounds its in-memory deduplication map at `2_000` entries, pruning expired windows first and evicting oldest entries on overflow.
