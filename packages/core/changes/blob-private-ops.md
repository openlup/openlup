---
kind: feature
audience: npm
---

`@openlup/core/platform-runtime` adds optional private object-storage operations
to `BlobStoragePort`: `read?(key)`, `signedReadUrl?(key, { expiresInSeconds })`
and `signedUploadUrl?(key, { expiresInSeconds, contentType })`. Signed URL
expiry values outside `1` to `604800` seconds refuse with
`blob_signed_url_expiry_invalid`.
