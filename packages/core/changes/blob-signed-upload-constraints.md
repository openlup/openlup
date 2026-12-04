---
kind: feature
audience: npm
---

`BlobStoragePort.signedUploadUrl` accepts optional `noOverwrite` and
`contentLengthBytes` for atomic create-only uploads and exact PUT body length.
Adapters that offer constrained grants refuse unsupported requests before
returning a URL. Omitting both options preserves existing grants.
