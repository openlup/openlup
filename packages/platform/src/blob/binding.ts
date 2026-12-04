// Blob port binding for bundle composition.
//
// Maps the selected blob capability to a concrete BlobStoragePort built from env: filesystem
// (the local development default), S3-compatible storage (the default client unless one is
// injected), Vercel Blob (with the injected `@vercel/blob` module) and Supabase Storage (a
// ready storage client supplied by the injected factory).
// A capability whose settings or client are missing stays unbound (null); readiness reports it.

import type { BlobStoragePort } from "@openlup/core/platform-runtime";

import { createFilesystemBlobStorage } from "./filesystem.js";
import { createS3BlobStorage, type S3ObjectClient } from "./s3.js";
import { createS3ClientFromEnv } from "./s3Client.js";
import { createSupabaseBlobStorage, type SupabaseStorageClient } from "./supabase.js";
import { createVercelBlobStorage, type VercelBlobSdk } from "./vercel.js";

type Env = Record<string, string | undefined>;

export interface BlobBindingDeps {
  /** The `@vercel/blob` module; without it the vercel-blob capability stays unbound. */
  vercelBlob?: VercelBlobSdk;
  /** S3 client factory; defaults to `createS3ClientFromEnv`. */
  s3ClientFactory?: (env: Env) => S3ObjectClient;
  /** Ready Supabase Storage client factory; without it the supabase capability stays unbound. */
  supabaseStorageClient?: () => SupabaseStorageClient;
}

function defaultS3BaseUrl(env: Env, bucket: string): string {
  const endpoint = env.BLOB_S3_ENDPOINT?.trim().replace(/\/+$/, "");
  if (endpoint) return `${endpoint}/${bucket}`;
  const region = env.BLOB_S3_REGION?.trim() || "us-east-1";
  const hostSuffix = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
  return `https://s3.${region}.${hostSuffix}/${bucket}`;
}

function verifiedSignedUploadConstraints(value: string | undefined) {
  const constraints = new Set<"no_overwrite" | "content_length">();
  if (!value?.trim()) return constraints;
  for (const name of value.split(",")) {
    const constraint = name.trim();
    if (constraint !== "no_overwrite" && constraint !== "content_length") {
      throw new Error("blob_s3_signed_upload_constraints_invalid: BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS must list no_overwrite, content_length, or both");
    }
    constraints.add(constraint);
  }
  return constraints;
}

/** Resolve the BlobStoragePort for a blob capability, or null when it cannot be bound. */
export function bindBlobPort(
  blobKind: string,
  env: Env,
  deps: BlobBindingDeps = {},
): BlobStoragePort | null {
  switch (blobKind) {
    case "vercel-blob":
      return deps.vercelBlob ? createVercelBlobStorage({ env, sdk: deps.vercelBlob }) : null;
    case "filesystem":
      return env.BLOB_FS_ROOT && env.BLOB_FS_BASE_URL
        ? createFilesystemBlobStorage({ root: env.BLOB_FS_ROOT, baseUrl: env.BLOB_FS_BASE_URL })
        : null;
    case "s3": {
      const bucket = env.BLOB_S3_BUCKET;
      if (!bucket) return null;
      // Bucket-only (derived URL) path: refuse leading/trailing whitespace rather than trimming.
      if (!env.BLOB_S3_BASE_URL && /^\s|\s$/.test(bucket)) {
        throw new Error(
          "blob_s3_bucket_invalid: BLOB_S3_BUCKET must not have leading or trailing whitespace when deriving a URL",
        );
      }
      const constraints = verifiedSignedUploadConstraints(env.BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS);
      return createS3BlobStorage((deps.s3ClientFactory ?? createS3ClientFromEnv)(env), {
        bucket,
        baseUrl: env.BLOB_S3_BASE_URL || defaultS3BaseUrl(env, bucket),
        verifiedSignedUploadConstraints: constraints,
      });
    }
    case "supabase": {
      if (!deps.supabaseStorageClient || !env.BLOB_SUPABASE_BUCKET) return null;
      return createSupabaseBlobStorage(deps.supabaseStorageClient(), env.BLOB_SUPABASE_BUCKET);
    }
    default:
      return null;
  }
}
