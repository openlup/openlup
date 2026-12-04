---
kind: fix
audience: npm
---

`@openlup/platform/blob` now distinguishes missing objects from failed existence
checks. Failed checks reject with `blob_exists_unavailable` and retain the
underlying error as the cause. Listings sort keys after collecting all pages
and reject invalid continuation with `blob_list_pagination_invalid`.
Supabase listings support clients with defaulted paging options. Clients that
ignore paging options can return their complete first page again.
