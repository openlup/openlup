// S3-compatible adapter for the platform-runtime BlobStoragePort.
//
// Targets any S3-compatible object store (AWS S3, MinIO, R2, Spaces) used by a self-hosted
// node-postgres bundle. To stay credential-free in CI and avoid pulling a new SDK dependency
// into this wave, it depends on a minimal STRUCTURAL client interface (PutObject/HeadObject/
// DeleteObject/ListObjectsV2, plus optional GetObject and presign members). A thin factory over
// `@aws-sdk/client-s3` (and optionally `@aws-sdk/s3-request-presigner`) satisfies this shape;
// tests inject a fake. URLs are derived from a configurable public base (CDN or path-style).

import type { BlobStoragePort } from "@openlup/core/platform-runtime";

import { assertSafeBlobKey } from "./assertSafeBlobKey.js";
import { assertSignedUrlExpiry } from "./expiry.js";

export interface S3ObjectClient {
  putObject(input: {
    Bucket: string;
    Key: string;
    Body: Uint8Array | Buffer;
    ContentType?: string;
  }): Promise<unknown>;
  headObject(input: { Bucket: string; Key: string }): Promise<unknown>;
  deleteObject(input: { Bucket: string; Key: string }): Promise<unknown>;
  listObjectsV2(input: {
    Bucket: string;
    Prefix?: string;
    ContinuationToken?: string;
  }): Promise<{ Contents?: Array<{ Key?: string }> }>;
  getObject?(input: { Bucket: string; Key: string }): Promise<{
    Body?:
      | Uint8Array
      | { transformToByteArray(): Promise<Uint8Array> }
      | AsyncIterable<Uint8Array | string>;
  }>;
  presignGetObject?(
    input: { Bucket: string; Key: string },
    options: { expiresInSeconds: number },
  ): Promise<string>;
  presignPutObject?(
    input: { Bucket: string; Key: string; ContentType: string; IfNoneMatch?: "*"; ContentLength?: number },
    options: { expiresInSeconds: number },
  ): Promise<string>;
}

export interface S3BlobOptions {
  bucket: string;
  /** Base URL for objects, e.g. https://cdn.example.com or a path-style endpoint URL (not a public read grant). */
  baseUrl: string;
  defaultContentType?: string;
  /** Constraints verified for this endpoint, bucket, signer and service configuration. */
  verifiedSignedUploadConstraints?: ReadonlySet<"no_overwrite" | "content_length">;
}

export function createS3BlobStorage(client: S3ObjectClient, options: S3BlobOptions): BlobStoragePort {
  const bucket = options.bucket;
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const defaultContentType = options.defaultContentType ?? "application/octet-stream";
  const verifiedConstraints = new Set(options.verifiedSignedUploadConstraints);

  const port: BlobStoragePort = {
    urlFor(key: string): string {
      return `${baseUrl}/${assertSafeBlobKey(key)}`;
    },

    async upload(key, data, opts) {
      const objectKey = assertSafeBlobKey(key);
      await client.putObject({
        Bucket: bucket,
        Key: objectKey,
        Body: data,
        ContentType: opts?.contentType ?? defaultContentType,
      });
      return { url: this.urlFor(objectKey), pathname: objectKey };
    },

    async exists(key) {
      const objectKey = assertSafeBlobKey(key);
      try {
        await client.headObject({ Bucket: bucket, Key: objectKey });
        return true;
      } catch (error) {
        if (isS3NotFoundError(error)) return false;
        throw new Error("blob_exists_unavailable", { cause: error });
      }
    },

    async delete(keyOrUrl) {
      const objectKey = assertSafeBlobKey(stripBaseUrl(keyOrUrl, baseUrl));
      await client.deleteObject({ Bucket: bucket, Key: objectKey });
    },

    async list(prefix) {
      const input: Parameters<S3ObjectClient["listObjectsV2"]>[0] = {
        Bucket: bucket, Prefix: prefix ? normalizePrefix(prefix) : undefined,
      };
      const keys: string[] = [];
      const seen = new Set<string>();
      for (;;) {
        const page = await client.listObjectsV2({ ...input });
        for (const { Key } of page.Contents ?? []) {
          if (typeof Key === "string") keys.push(Key);
        }
        const truncated = "IsTruncated" in page ? page.IsTruncated : undefined;
        const token = "NextContinuationToken" in page ? page.NextContinuationToken : undefined;
        if ((truncated === false || truncated === undefined) && token === undefined) return { keys: keys.sort() };
        if (truncated !== true || typeof token !== "string" || token.length === 0 || seen.has(token)) {
          throw new Error("blob_list_pagination_invalid");
        }
        seen.add(token);
        input.ContinuationToken = token;
      }
    },
  };

  if (client.getObject) {
    const getObject = client.getObject.bind(client);
    port.read = async (key) => {
      const objectKey = assertSafeBlobKey(key);
      try {
        const result = await getObject({ Bucket: bucket, Key: objectKey });
        return await bodyToBytes(result.Body);
      } catch (error) {
        if (isS3NotFoundError(error)) return null;
        throw error;
      }
    };
  }

  if (client.presignGetObject) {
    const presignGetObject = client.presignGetObject.bind(client);
    port.signedReadUrl = async (key, opts) => {
      const objectKey = assertSafeBlobKey(key);
      const expiresInSeconds = assertSignedUrlExpiry(opts.expiresInSeconds);
      return presignGetObject(
        { Bucket: bucket, Key: objectKey },
        { expiresInSeconds },
      );
    };
  }

  if (client.presignPutObject) {
    const presignPutObject = client.presignPutObject.bind(client);
    port.signedUploadUrl = async (key, opts) => {
      const objectKey = assertSafeBlobKey(key);
      const expiresInSeconds = assertSignedUrlExpiry(opts.expiresInSeconds);
      const noOverwrite = opts.noOverwrite === true;
      const length = opts.contentLengthBytes;
      if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
        throw new Error("blob_signed_upload_length_invalid: contentLengthBytes must be a nonnegative safe integer");
      }
      const input: Parameters<typeof presignPutObject>[0] = {
        Bucket: bucket, Key: objectKey, ContentType: opts.contentType,
      };
      const headers: Record<string, string> = { "Content-Type": opts.contentType };
      if (noOverwrite) {
        if (!verifiedConstraints.has("no_overwrite")) throw unverifiedConstraint("no_overwrite");
        input.IfNoneMatch = "*";
        headers["If-None-Match"] = "*";
      }
      if (length !== undefined) {
        if (!verifiedConstraints.has("content_length")) throw unverifiedConstraint("content_length");
        input.ContentLength = length;
        headers["Content-Length"] = String(length);
      }
      let url: string;
      try {
        url = await presignPutObject(input, { expiresInSeconds });
      } catch (cause) {
        if (!noOverwrite && length === undefined) throw cause;
        const requested = [noOverwrite && "no_overwrite", length !== undefined && "content_length"]
          .filter(Boolean).join(", ");
        throw new Error(`blob_signed_upload_constraint_unsupported: the S3 signer could not sign ${requested}`, { cause });
      }
      if (noOverwrite || length !== undefined) {
        const signed = URL.parse(url)?.searchParams.get("X-Amz-SignedHeaders")?.split(";");
        for (const header of ["Host", ...Object.keys(headers)]) {
          if (!signed?.includes(header.toLowerCase())) {
            throw new Error(`blob_signed_upload_constraint_unsupported: the S3 signer must sign ${header}`);
          }
        }
      }
      return { url, method: "PUT", headers };
    };
  }

  return port;
}

function unverifiedConstraint(constraint: string): Error {
  return new Error(`blob_signed_upload_constraint_unsupported: verify ${constraint} against this S3 configuration before enabling it`);
}

function normalizePrefix(prefix: string): string {
  return prefix.replace(/^\/+/, "");
}

function stripBaseUrl(keyOrUrl: string, baseUrl: string): string {
  return keyOrUrl.startsWith(`${baseUrl}/`) ? keyOrUrl.slice(baseUrl.length + 1) : keyOrUrl;
}

function isS3NotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    Code?: unknown;
    message?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const codes = [candidate.name, candidate.code, candidate.Code].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const status = candidate.$metadata?.httpStatusCode;
  if (typeof status === "number" && status !== 404) return false;
  if (codes.some((value) => value === "NoSuchBucket" || /bucket/i.test(value))) {
    return false;
  }
  if (codes.some((value) => value === "NoSuchKey" || value === "NotFound")) {
    return true;
  }
  if (status === 404) {
    if (
      typeof candidate.message === "string"
      && /no\s*such\s*bucket|bucket\s+not\s+found|specified\s+bucket\s+does\s+not\s+exist/i.test(
        candidate.message,
      )
    ) {
      return false;
    }
    return true;
  }
  return false;
}

async function bodyToBytes(
  body:
    | Uint8Array
    | { transformToByteArray(): Promise<Uint8Array> }
    | AsyncIterable<Uint8Array | string>
    | undefined,
): Promise<Uint8Array> {
  if (body === undefined) return new Uint8Array(0);
  if (body instanceof Uint8Array) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if ("transformToByteArray" in body && typeof body.transformToByteArray === "function") {
    const bytes = await body.transformToByteArray();
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (Symbol.asyncIterator in body) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
    }
    const combined = Buffer.concat(chunks);
    return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
  }
  throw new Error("s3_blob_body_unreadable");
}
