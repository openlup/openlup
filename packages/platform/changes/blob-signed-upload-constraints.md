---
kind: feature
audience: npm
---

The S3 blob adapter supports create-only and exact-length signed PUT grants
for verified deployments. Enable verified constraints server-side via
`BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS` or pass `verifiedSignedUploadConstraints`
to `createS3BlobStorage`. Constrained grants include the required signed
headers. The default continues to issue legacy grants only.
