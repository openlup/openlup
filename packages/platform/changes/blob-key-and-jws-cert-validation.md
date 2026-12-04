---
kind: fix
audience: npm
---

Hardens object-storage key validation and webhook X.509 certificate verification:

- Rejects unsafe object-storage keys (empty keys, leading or trailing slashes,
  `.` or `..` path segments, backslashes, `?`, `#`, NUL, and ASCII control
  characters) across all built-in `@openlup/platform/blob` adapters while
  preserving valid nested keys, and validates URL origins on URL-based deletes.
- Enforces the `validFromDate <= now <= validToDate` validity window for both
  the signing certificate and root certificate during detached JWS webhook
  certificate-chain verification.
