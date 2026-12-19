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

import { assertSafeBlobKey, assertSafeBlobPrefix } from "./assertSafeBlobKey.js";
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
    options?: { limit?: number; offset?: number },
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
      const validKey = assertSafeBlobKey(key);
      return from().getPublicUrl(validKey).data.publicUrl;
    },

    async upload(key, data, opts) {
      const validKey = assertSafeBlobKey(key);
      const bucketApi = from();
      const result = await bucketApi.upload(validKey, data, {
        contentType: opts?.contentType ?? defaultContentType,
        upsert: true,
      });
      if (result.error) {
        throw new Error(`supabase_storage_upload_failed:${result.error.message ?? "unknown"}`);
      }
      return { url: bucketApi.getPublicUrl(validKey).data.publicUrl, pathname: validKey };
    },

    async exists(key) {
      const validKey = assertSafeBlobKey(key);
      // List the parent folder to keep supporting clients with only the structural bucket API.
      const slash = validKey.lastIndexOf("/");
      const folder = slash >= 0 ? validKey.slice(0, slash) : "";
      const leaf = slash >= 0 ? validKey.slice(slash + 1) : validKey;
      try {
        return (await listFolder(from(), folder || undefined, leaf)).length > 0;
      } catch (error) {
        throw new Error("blob_exists_unavailable", { cause: error });
      }
    },

    async delete(keyOrUrl) {
      const validKey = assertSafeBlobKey(toBucketKey(keyOrUrl, bucket));
      const result = await from().remove([validKey]);
      if (result.error) {
        throw new Error(`supabase_storage_remove_failed:${result.error.message ?? "unknown"}`);
      }
    },

    async list(prefix) {
      const safePrefix = assertSafeBlobPrefix(prefix);
      const bucketApi = from();
      const keys: string[] = [];
      const appendFolder = async (folder?: string): Promise<void> => {
        const base = folder ? `${folder.replace(/\/$/, "")}/` : "";
        for (const entry of await listFolder(bucketApi, folder)) {
          const key = `${base}${entry.name}`;
          if (isFolder(entry)) await appendFolder(key);
          else keys.push(key);
        }
      };
      try {
        await appendFolder(safePrefix);
      } catch (error) {
        if (error instanceof BlobListPaginationError) throw error;
        const message = (error as { message?: string } | null)?.message ?? "unknown";
        throw new Error(`supabase_storage_list_failed:${message}`, { cause: error });
      }
      return { keys: keys.sort() };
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

class BlobListPaginationError extends Error {
  constructor() {
    super("blob_list_pagination_invalid");
  }
}

function isFolder(entry: object): boolean {
  return "id" in entry && entry.id === null;
}

async function listFolder(bucket: SupabaseStorageBucket, prefix: string | undefined, findName?: string) {
  const limit = 100;
  const entries: Array<{ name: string }> = [];
  const seen = new Set<string>();
  let firstIdentities: string[] | undefined;
  for (let offset = 0; ; offset += limit) {
    const { data, error } = await bucket.list(prefix, { limit, offset });
    if (error) throw error;
    if (!data) throw new Error("blob_list_result_invalid");
    const identities = data.map((entry) => JSON.stringify([entry.name, isFolder(entry)]));
    if (
      offset === limit && firstIdentities && identities.length === firstIdentities.length &&
      identities.every((identity, i) => identity === firstIdentities?.[i])
    ) {
      // A client that ignores paging options returns its complete first page again on the
      // second request only; any later or partial repeat is refused below.
      return entries;
    }
    firstIdentities ??= identities;
    if (identities.some((identity) => seen.has(identity))) throw new BlobListPaginationError();
    for (const identity of identities) seen.add(identity);
    if (findName === undefined) {
      for (const entry of data) entries.push(entry);
    } else {
      const match = data.find((entry) => entry.name === findName && !isFolder(entry));
      if (match) return [match];
    }
    if (data.length < limit) return entries;
  }
}

// Accept either a bucket-relative key or a full public URL; strip everything up to and
// including the bucket segment so remove() always gets a bucket-relative path.
function toBucketKey(keyOrUrl: string, bucket: string): string {
  const marker = `/storage/v1/object/public/${bucket}/`;
  const idx = keyOrUrl.indexOf(marker);
  if (idx >= 0) return keyOrUrl.slice(idx + marker.length);
  return keyOrUrl;
}

function hasC1ControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x80 && code <= 0x9f) return true;
  }
  return false;
}

// Private operations refuse traversal, encoding, control, and path-terminating characters ("?" and
// "#" end the path because the Supabase Storage SDK interpolates keys unencoded into request URLs).
function assertSupabaseObjectKey(key: string): string {
  assertSafeBlobKey(key, "supabase_storage_key_invalid");
  if (key.includes("%") || hasC1ControlCharacter(key)) {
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
