---
kind: feature
audience: npm
---

`@openlup/platform/blob` adds optional private object-storage operations across
its adapters while preserving existing default and unset paths:

- `S3ObjectClient` gains optional `getObject`, `presignGetObject` and
  `presignPutObject` members; `S3Sdk` gains optional `GetObjectCommand`.
  `createS3BlobStorage` declares `read`, `signedReadUrl` and `signedUploadUrl`
  only when the supplied client exposes the corresponding member.
- `createS3ClientFromEnv` provides all three operations, loading the optional
  `@aws-sdk/s3-request-presigner` peer lazily on first presign call with the
  existing `OPENLUP_E_PEER_MISSING` error shape, signing `Content-Type` on
  presigned PUT uploads with `requestChecksumCalculation: "WHEN_REQUIRED"` (so
  signed uploads never embed empty-body checksums), and supporting opt-in
  `BLOB_S3_CHECKSUMS=when_required` for direct S3 client operations.
- `bindBlobPort` binds `s3` with `BLOB_S3_BUCKET` alone, deriving the
  endpoint's path-style address (not a public read grant) when
  `BLOB_S3_BASE_URL` is omitted.
- `SupabaseStorageBucket` gains optional `download` and `createSignedUrl`
  members for `read` and `signedReadUrl`; `createFilesystemBlobStorage` adds
  `read`.
