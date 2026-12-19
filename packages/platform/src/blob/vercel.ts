// Vercel Blob adapter for the platform-runtime BlobStoragePort.
//
// Wraps the CURRENT `@vercel/blob` behavior 1:1 so the default vercel-supabase bundle is
// byte-identical: public access, image content-type pass-through, no random suffix, the same
// 30-day cache-control, O(1) head() existence checks, and the deterministic public CDN URL
// derived from the store id encoded in BLOB_READ_WRITE_TOKEN. Operates on FULL keys
// (pathnames); any key prefix or suffix stays in the consuming facade.

import type { BlobStoragePort } from "@openlup/core/platform-runtime";

import { assertSafeBlobKey, assertSafeBlobPrefix } from "./assertSafeBlobKey.js";

/**
 * The `@vercel/blob` functions this adapter calls, supplied by the application (pass the module
 * itself). The SDK reads its own credentials from the environment, as before.
 */
export interface VercelBlobSdk {
  put(
    pathname: string,
    body: Buffer,
    options: { access: "public"; contentType: string; addRandomSuffix: boolean; cacheControlMaxAge: number },
  ): Promise<{ url: string; pathname: string }>;
  head(url: string): Promise<{ url?: string } | null | undefined>;
  del(url: string): Promise<unknown>;
  list(options: { prefix?: string; cursor?: string }): Promise<{ blobs: VercelBlobEntry[] }>;
}

const DEFAULT_CACHE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

export interface VercelBlobAdapterOptions {
  /** The `@vercel/blob` module. */
  sdk: VercelBlobSdk;
  /** Environment whose BLOB_READ_WRITE_TOKEN is read at each call when `token` is absent. */
  env: Record<string, string | undefined>;
  /**
   * Explicit token for deriving the public store URL (`urlFor`, `exists`); takes precedence over
   * `env`. Upload, list and delete use the credentials the injected SDK reads itself, so `env` and
   * `token` must name the same store as the SDK's own configuration.
   */
  token?: string;
  /** Default content-type when an upload omits one (image/png when absent). */
  defaultContentType?: string;
  cacheControlMaxAge?: number;
}

/** A listed blob plus the Vercel-specific metadata (uploadedAt) used by TTL cleanup. */
export interface VercelBlobEntry {
  pathname: string;
  url: string;
  uploadedAt: Date;
}

/**
 * Vercel-specific extension over the neutral BlobStoragePort.list(): also surfaces uploadedAt
 * so the TTL cron can prune by age. Not part of the port contract (other backends carry no
 * equivalent metadata); consumers needing it depend on this adapter shape explicitly.
 */
export interface VercelBlobStorage extends BlobStoragePort {
  /** Lists all pages in provider order and rejects invalid continuation with `blob_list_pagination_invalid`. */
  listDetailed(prefix?: string): Promise<{ blobs: VercelBlobEntry[] }>;
}

/** Parse the public store id from a `vercel_blob_rw_{storeId}_{secret}` token. */
export function parseVercelStoreId(token: string | undefined): string {
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN missing");
  const m = token.match(/^vercel_blob_rw_([a-zA-Z0-9]+)_/);
  if (!m) throw new Error("invalid BLOB_READ_WRITE_TOKEN format");
  return m[1]!.toLowerCase();
}

async function collectListedBlobs<T>(
  sdk: VercelBlobSdk,
  prefix: string | undefined,
  project: (entry: VercelBlobEntry) => T,
): Promise<T[]> {
  const input: { prefix?: string; cursor?: string } = prefix ? { prefix } : {};
  const entries: T[] = [];
  const seen = new Set<string>();
  for (;;) {
    const page = await sdk.list({ ...input });
    for (const entry of page.blobs) entries.push(project(entry));
    if (!("hasMore" in page) || !page.hasMore) return entries;
    const cursor = "cursor" in page ? page.cursor : undefined;
    if (page.hasMore !== true || typeof cursor !== "string" || cursor.length === 0 || seen.has(cursor)) {
      throw new Error("blob_list_pagination_invalid");
    }
    seen.add(cursor);
    input.cursor = cursor;
  }
}

export function createVercelBlobStorage(
  options: VercelBlobAdapterOptions,
): VercelBlobStorage {
  const resolveToken = (): string | undefined => options.token ?? options.env.BLOB_READ_WRITE_TOKEN;
  const cacheControlMaxAge = options.cacheControlMaxAge ?? DEFAULT_CACHE_MAX_AGE_SECONDS;
  const defaultContentType = options.defaultContentType ?? "image/png";

  return {
    urlFor(key: string): string {
      const validKey = assertSafeBlobKey(key);
      const storeId = parseVercelStoreId(resolveToken());
      return `https://${storeId}.public.blob.vercel-storage.com/${validKey}`;
    },

    async upload(key, data, opts) {
      const validKey = assertSafeBlobKey(key);
      const result = await options.sdk.put(validKey, toUploadBody(data), {
        access: "public",
        contentType: opts?.contentType ?? defaultContentType,
        addRandomSuffix: false,
        cacheControlMaxAge,
      });
      return { url: result.url, pathname: result.pathname };
    },

    async exists(key) {
      const validKey = assertSafeBlobKey(key);
      try {
        const result = await options.sdk.head(this.urlFor(validKey));
        if (result == null) return false;
        if (result.url) return true;
        throw new Error("blob_head_result_invalid");
      } catch (error) {
        const sdk = options.sdk;
        const NotFound = "BlobNotFoundError" in sdk ? sdk.BlobNotFoundError : undefined;
        if ((typeof NotFound === "function" && NotFound.prototype && error instanceof NotFound)
          || (error instanceof Error && (error.name === "BlobNotFoundError"
            || error.constructor.name === "BlobNotFoundError"))) return false;
        throw new Error("blob_exists_unavailable", { cause: error });
      }
    },

    async delete(keyOrUrl) {
      const target = assertSafeVercelDeleteTarget(keyOrUrl, resolveToken());
      await options.sdk.del(target);
    },

    async list(prefix) {
      const safePrefix = assertSafeBlobPrefix(prefix);
      const keys = await collectListedBlobs(options.sdk, safePrefix, ({ pathname }) => pathname);
      return { keys: keys.sort() };
    },

    async listDetailed(prefix) {
      const safePrefix = assertSafeBlobPrefix(prefix);
      const blobs = await collectListedBlobs(options.sdk, safePrefix, ({ pathname, url, uploadedAt }) => ({
        pathname, url, uploadedAt,
      }));
      return { blobs };
    },
  };
}

const VERCEL_BLOB_PUBLIC_HOST_RE = /^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$/i;

function assertSafeVercelDeleteTarget(
  keyOrUrl: string,
  token: string | undefined,
): string {
  if (/^https?:\/\//i.test(keyOrUrl)) {
    let parsed: URL;
    try {
      parsed = new URL(keyOrUrl);
    } catch {
      throw new Error(`blob_url_invalid:${keyOrUrl}`);
    }
    if (
      parsed.protocol !== "https:"
      || parsed.port
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
    ) {
      throw new Error(`blob_url_invalid:${keyOrUrl}`);
    }
    if (token) {
      const expectedOrigin = `https://${parseVercelStoreId(token)}.public.blob.vercel-storage.com`;
      if (parsed.origin !== expectedOrigin) {
        throw new Error(`blob_url_origin_invalid:${keyOrUrl}`);
      }
    } else if (!VERCEL_BLOB_PUBLIC_HOST_RE.test(parsed.hostname)) {
      throw new Error(`blob_url_origin_invalid:${keyOrUrl}`);
    }
    if (!keyOrUrl.startsWith(`${parsed.origin}/`)) {
      throw new Error(`blob_url_invalid:${keyOrUrl}`);
    }
    assertSafeBlobKey(keyOrUrl.slice(parsed.origin.length + 1));
    return keyOrUrl;
  }
  return assertSafeBlobKey(keyOrUrl);
}

// @vercel/blob's put() accepts string | Buffer | Blob | ReadableStream etc. Buffer is a
// Uint8Array subclass, so both port input shapes pass straight through.
function toUploadBody(data: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}
