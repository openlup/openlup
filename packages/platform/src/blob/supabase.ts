// Supabase Storage adapter for the platform-runtime BlobStoragePort.
//
// Wraps `client.storage.from(bucket)` 1:1 with the existing application storage usage:
// upsert uploads, public-URL resolution via getPublicUrl, bucket-scoped list/remove, and
// private read/signedReadUrl. Keys are bucket-relative paths. Behavior for existing operations
// matches the current inline storage calls so the default vercel-supabase bundle is byte-identical.
//
// To keep `client.storage.from(bucket)` lazy at construction (and keep the port a plain object
// compatible with Object.freeze and Object.keys), this adapter always exposes `read` and
// `signedReadUrl`. Presence-based discovery on this adapter is not a contract: every maintained
// supabase-js storage client provides `download` and `createSignedUrl`, and an injected bucket
// lacking one rejects at call time with the corresponding `*_unavailable` error.

import type { BlobStoragePort } from "@openlup/core/platform-runtime";

import { assertSignedUrlExpiry } from "./expiry.js";

/** Minimal structural shape of the Supabase Storage bucket API we depend on. */
export interface SupabaseStorageBucket {
  upload(
    path: string,
    bytes: Uint8Array | Buffer,
    options?: { contentType?: string; upsert?: boolean },
  ): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
  remove(paths: string[]): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
  list(
    prefix?: string,
  ): PromiseLike<{ data: Array<{ name: string }> | null; error: { message?: string } | null }>;
  getPublicUrl(path: string): { data: { publicUrl: string } };
  download?(path: string): PromiseLike<{
    data: Uint8Array | { arrayBuffer(): Promise<ArrayBuffer> } | null;
    error: {
      message?: string;
      statusCode?: string | number;
      status?: number;
      code?: string;
      error?: string;
      name?: string;
    } | null;
  }>;
  createSignedUrl?(
    path: string,
    expiresIn: number,
  ): PromiseLike<{
    data: { signedUrl: string } | null;
    error: { message?: string } | null;
  }>;
}

export interface SupabaseStorageClient {
  storage: { from(bucket: string): SupabaseStorageBucket };
}

/**
 * Create a `BlobStoragePort` backed by a Supabase Storage bucket.
 *
 * Keeps `client.storage.from(bucket)` lazy and always exposes `read` and `signedReadUrl` on a
 * plain object. Presence-based discovery of those members is not a contract on this adapter: an
 * injected bucket lacking `download` or `createSignedUrl` rejects at call time with the
 * corresponding `*_unavailable` error.
 */
export function createSupabaseBlobStorage(
  client: SupabaseStorageClient,
  bucket: string,
  options: { defaultContentType?: string } = {},
): BlobStoragePort {
  const from = (): SupabaseStorageBucket => client.storage.from(bucket);
  const defaultContentType = options.defaultContentType ?? "application/octet-stream";

  return {
    urlFor(key: string): string {
      return from().getPublicUrl(key).data.publicUrl;
    },

    async upload(key, data, opts) {
      const bucketApi = from();
      const result = await bucketApi.upload(key, data, {
        contentType: opts?.contentType ?? defaultContentType,
        upsert: true,
      });
      if (result.error) {
        throw new Error(`supabase_storage_upload_failed:${result.error.message ?? "unknown"}`);
      }
      return { url: bucketApi.getPublicUrl(key).data.publicUrl, pathname: key };
    },

    async exists(key) {
      // Supabase has no head(); list the parent folder and match the leaf name.
      const slash = key.lastIndexOf("/");
      const folder = slash >= 0 ? key.slice(0, slash) : "";
      const leaf = slash >= 0 ? key.slice(slash + 1) : key;
      const result = await from().list(folder || undefined);
      if (result.error) return false;
      return (result.data ?? []).some((entry) => entry.name === leaf);
    },

    async delete(keyOrUrl) {
      const result = await from().remove([toBucketKey(keyOrUrl, bucket)]);
      if (result.error) {
        throw new Error(`supabase_storage_remove_failed:${result.error.message ?? "unknown"}`);
      }
    },

    async list(prefix) {
      const result = await from().list(prefix);
      if (result.error) {
        throw new Error(`supabase_storage_list_failed:${result.error.message ?? "unknown"}`);
      }
      const base = prefix ? `${prefix.replace(/\/$/, "")}/` : "";
      return { keys: (result.data ?? []).map((entry) => `${base}${entry.name}`) };
    },

    async read(key) {
      const validKey = assertSupabaseObjectKey(key);
      const bucketApi = from();
      if (typeof bucketApi.download !== "function") {
        throw new Error("supabase_storage_read_failed:download_unavailable");
      }
      const result = await bucketApi.download(validKey);
      if (result.error) {
        if (isSupabaseNotFoundError(result.error)) return null;
        throw new Error(`supabase_storage_read_failed:${result.error.message ?? "unknown"}`);
      }
      if (result.data === null) return null;
      if (result.data instanceof Uint8Array) {
        return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
      }
      return new Uint8Array(await result.data.arrayBuffer());
    },

    async signedReadUrl(key, opts) {
      const validKey = assertSupabaseObjectKey(key);
      const expiresInSeconds = assertSignedUrlExpiry(opts.expiresInSeconds);
      const bucketApi = from();
      if (typeof bucketApi.createSignedUrl !== "function") {
        throw new Error("supabase_storage_signed_read_url_failed:createSignedUrl_unavailable");
      }
      const result = await bucketApi.createSignedUrl(validKey, expiresInSeconds);
      if (result.error || !result.data?.signedUrl) {
        throw new Error(
          `supabase_storage_signed_read_url_failed:${result.error?.message ?? "unknown"}`,
        );
      }
      return result.data.signedUrl;
    },
  };
}

// Accept either a bucket-relative key or a full public URL; strip everything up to and
// including the bucket segment so remove() always gets a bucket-relative path.
function toBucketKey(keyOrUrl: string, bucket: string): string {
  const marker = `/storage/v1/object/public/${bucket}/`;
  const idx = keyOrUrl.indexOf(marker);
  if (idx >= 0) return keyOrUrl.slice(idx + marker.length);
  return keyOrUrl;
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

// Private operations refuse traversal, encoding, control, and path-terminating characters ("?" and
// "#" end the path because the Supabase Storage SDK interpolates keys unencoded into request URLs).
function assertSupabaseObjectKey(key: string): string {
  if (
    typeof key !== "string"
    || key.length === 0
    || key.startsWith("/")
    || key.includes("\\")
    || key.includes("%")
    || key.includes("?")
    || key.includes("#")
    || hasControlCharacter(key)
  ) {
    throw new Error(`supabase_storage_key_invalid:${key}`);
  }
  const segments = key.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`supabase_storage_key_invalid:${key}`);
  }
  return key;
}

function parseHttpStatus(value: string | number | undefined): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) return Number(value.trim());
  return null;
}

function isSupabaseNotFoundError(error: {
  message?: string;
  statusCode?: string | number;
  status?: number;
  code?: string;
  error?: string;
  name?: string;
}): boolean {
  const status = parseHttpStatus(error.status);
  const statusCode = parseHttpStatus(error.statusCode);

  if (status === 401 || status === 403 || statusCode === 401 || statusCode === 403) {
    return false;
  }

  // Match HTTP 404 (including Supabase's legacy HTTP 400 wrapper carrying statusCode "404").
  const isHttp404 =
    (statusCode === 404 && (status === null || status === 404 || status === 400))
    || (status === 404 && (statusCode === null || statusCode === 404));
  if (!isHttp404) {
    return false;
  }

  const rawStatusCode = typeof error.statusCode === "string" && statusCode === null
    ? error.statusCode
    : undefined;
  const hasNoSuchKeyCode = [error.code, error.error, rawStatusCode].some(
    (value) => typeof value === "string" && value.trim() === "NoSuchKey",
  );
  if (hasNoSuchKeyCode) {
    return true;
  }

  // A non-empty error.code or error.error other than NoSuchKey or the generic "not_found" decides
  // on its own; otherwise the "Object not found" message prefix decides.
  const providerCode = typeof error.code === "string" ? error.code.trim() : "";
  if (providerCode.length > 0 && providerCode !== "not_found") {
    return false;
  }
  const legacyError = typeof error.error === "string" ? error.error.trim() : "";
  if (legacyError.length > 0 && legacyError !== "not_found") {
    return false;
  }

  return (error.message ?? "").trim().startsWith("Object not found");
}
