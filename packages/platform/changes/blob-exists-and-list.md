---
kind: fix
audience: npm
---

`@openlup/platform/blob` now distinguishes missing objects from failed existence
checks. Failed checks reject with `blob_exists_unavailable` and retain the
underlying error as the cause. Listings follow every page and reject invalid
continuation with `blob_list_pagination_invalid`.
