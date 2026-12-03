// Supabase Storage adapter for the platform-runtime BlobStoragePort.
//
// Wraps `client.storage.from(bucket)` 1:1 with the existing application storage usage:
// upsert uploads, public-URL resolution via getPublicUrl, bucket-scoped list/remove, and
// optional private read/signedReadUrl when the bucket client supplies download/createSignedUrl.
// Keys are bucket-relative paths. Behavior matches the current inline storage calls so the
// default vercel-supabase bundle (which uses this for storage buckets) is byte-identical.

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

export function createSupabaseBlobStorage(
  client: SupabaseStorageClient,
  bucket: string,
  options: { defaultContentType?: string } = {},
): BlobStoragePort {
  const from = (): SupabaseStorageBucket => client.storage.from(bucket);
  const defaultContentType = options.defaultContentType ?? "application/octet-stream";

  const basePort: BlobStoragePort = {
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
  };

  const readImpl: NonNullable<BlobStoragePort["read"]> = async (key) => {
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
  };

  const signedReadUrlImpl: NonNullable<BlobStoragePort["signedReadUrl"]> = async (key, opts) => {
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
  };

  // Keep storage.from(bucket) lazy at construction while still exposing optional port members
  // only when the bucket actually implements download / createSignedUrl.
  let cachedCapabilities: { download: boolean; createSignedUrl: boolean } | null = null;
  const getCapabilities = (): { download: boolean; createSignedUrl: boolean } => {
    if (cachedCapabilities === null) {
      const bucketApi = from();
      cachedCapabilities = {
        download: typeof bucketApi.download === "function",
        createSignedUrl: typeof bucketApi.createSignedUrl === "function",
      };
    }
    return cachedCapabilities;
  };

  return new Proxy(basePort, {
    get(target, prop, receiver) {
      if (prop === "read") {
        return getCapabilities().download ? readImpl : undefined;
      }
      if (prop === "signedReadUrl") {
        return getCapabilities().createSignedUrl ? signedReadUrlImpl : undefined;
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (prop === "read") return getCapabilities().download;
      if (prop === "signedReadUrl") return getCapabilities().createSignedUrl;
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "read") {
        return getCapabilities().download
          ? { configurable: true, enumerable: true, writable: true, value: readImpl }
          : undefined;
      }
      if (prop === "signedReadUrl") {
        return getCapabilities().createSignedUrl
          ? { configurable: true, enumerable: true, writable: true, value: signedReadUrlImpl }
          : undefined;
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      const capabilities = getCapabilities();
      if (capabilities.download) keys.push("read");
      if (capabilities.createSignedUrl) keys.push("signedReadUrl");
      return keys;
    },
  });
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

const SUPABASE_OBJECT_ABSENT_CODE =
  /^(?:no_?such_?key|not_?found|object_?not_?found|resource_?not_?found)$/i;
const SUPABASE_BUCKET_ABSENT_CODE =
  /^(?:no_?such_?bucket|bucket_?not_?found)$/i;
const SUPABASE_BUCKET_ABSENT_MESSAGE =
  /\bno\s*such\s*bucket\b|\bbucket\s+not\s+found\b|\bspecified\s+bucket\s+does\s+not\s+exist\b/i;
const SUPABASE_OBJECT_ABSENT_MESSAGE =
  /^(?:object\s+not\s+found(?:\s+in\s+bucket\b.*)?|the\s+resource\s+was\s+not\s+found|no\s*such\s*key)$/i;
const GENERIC_ERROR_CODES = new Set([
  "error",
  "storageerror",
  "storageapierror",
  "storageunknownerror",
  "not found",
]);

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
  const message = (error.message ?? "").trim();

  // Decide by HTTP status first: auth/permission failures always throw regardless of code or message.
  if (status === 401 || status === 403 || statusCode === 401 || statusCode === 403) {
    return false;
  }

  const rawStatusCode = typeof error.statusCode === "string" && statusCode === null
    ? error.statusCode
    : undefined;
  const codes = [error.code, error.error, error.name, rawStatusCode]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && !GENERIC_ERROR_CODES.has(value.toLowerCase()));

  if (codes.some((code) => SUPABASE_BUCKET_ABSENT_CODE.test(code) || /bucket/i.test(code))) {
    return false;
  }

  const is404 = statusCode === 404 || status === 404;
  const hasNonMissStatus =
    (statusCode !== null && statusCode !== 404)
    || (status !== null && status !== 404 && status !== 400);
  if (hasNonMissStatus) {
    return false;
  }

  if (codes.length > 0) {
    return codes.some((code) => SUPABASE_OBJECT_ABSENT_CODE.test(code));
  }

  if (is404) {
    return !SUPABASE_BUCKET_ABSENT_MESSAGE.test(message);
  }
  return SUPABASE_OBJECT_ABSENT_MESSAGE.test(message);
}
