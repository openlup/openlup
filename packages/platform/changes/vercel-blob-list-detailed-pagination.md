---
kind: fix
audience: npm
---

- Fixed `VercelBlobStorage.listDetailed(prefix)` to return blobs and their
  upload timestamps from every page in provider order. Invalid pagination
  rejects with `blob_list_pagination_invalid`.
