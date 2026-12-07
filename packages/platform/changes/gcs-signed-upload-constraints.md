---
kind: feature
audience: npm
---

### Constrained signed PUTs for Cloud Storage

The experimental `@openlup/platform/blob/gcs` entry composes a path-style XML
API transport with explicit GOOG4 or AWS4 HMAC signing. Hosts can mint
create-only, exact-length or capped single-request PUT grants after verifying
the requested combination in their deployment. The GCS upload options expose
`maxBytes` for the inclusive cap.
