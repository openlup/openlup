import type { BlobStoragePort } from "@openlup/core/platform-runtime";

import { assertSafeBlobKey } from "../assertSafeBlobKey.js";
import { assertSignedUrlExpiry } from "../expiry.js";
import { createS3BlobStorage } from "../s3.js";
import type { S3ObjectClient } from "../s3.js";
import { signPut } from "./signPut.js";

const host = "storage.googleapis.com";
const unsignedPayload = "UNSIGNED-PAYLOAD";
const signingModes = {
  "GOOG4-HMAC-SHA256": {
    query: "X-Goog", keyPrefix: "GOOG4", scope: ["auto", "storage", "goog4_request"],
  },
  "AWS4-HMAC-SHA256": {
    query: "X-Amz", keyPrefix: "AWS4", scope: ["us-east-1", "storage", "aws4_request"],
  },
} as const;

/** @experimental */
export interface GcsBlobOptions {
  bucket: string;
  defaultContentType?: string;
  signing: {
    algorithm: "GOOG4-HMAC-SHA256" | "AWS4-HMAC-SHA256";
    accessKeyId: string;
    secretAccessKey: string;
  };
  /** Attests the requested combinations for this bucket, signer and service configuration. */
  verifiedSignedUploadConstraints?: ReadonlySet<"no_overwrite" | "content_length" | "content_length_range">;
}

/** @experimental */
export type GcsSignedUploadOptions = Parameters<NonNullable<BlobStoragePort["signedUploadUrl"]>>[1] & {
  /** Inclusive upper bound in bytes. When an exact length is supplied, it must fit within this cap. */
  maxBytes?: number;
  /** Alias of `noOverwrite`: sign `x-goog-if-generation-match: 0`. Conflicting values are refused. */
  createOnly?: boolean;
};

/** @experimental */
export interface GcsBlobStorage extends BlobStoragePort {
  signedUploadUrl(
    key: string,
    options: GcsSignedUploadOptions,
  ): ReturnType<NonNullable<BlobStoragePort["signedUploadUrl"]>>;
}

/**
 * Compose a path-style XML API transport with an explicit HMAC V4 PUT signer.
 * @experimental
 */
export function createGcsBlobStorage(
  client: Omit<S3ObjectClient, "presignPutObject">,
  options: GcsBlobOptions,
): GcsBlobStorage {
  const { bucket, signing, defaultContentType } = options;
  const { algorithm, accessKeyId, secretAccessKey } = signing ?? {};
  if (
    typeof bucket !== "string" || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(bucket)
    || typeof algorithm !== "string" || !Object.hasOwn(signingModes, algorithm)
    || !isHmacInput(accessKeyId) || accessKeyId.includes("/") || !isHmacInput(secretAccessKey)
  ) {
    throw invalidConfiguration();
  }
  const mode = signingModes[algorithm];
  const verified = new Set(options.verifiedSignedUploadConstraints);
  for (const constraint of verified) {
    if (constraint !== "no_overwrite" && constraint !== "content_length" && constraint !== "content_length_range") {
      throw invalidConfiguration();
    }
  }

  const baseUrl = `https://${host}/${bucket}`;
  const delegate = createS3BlobStorage({
    putObject: (input) => client.putObject(input),
    headObject: (input) => client.headObject(input),
    deleteObject: (input) => client.deleteObject(input),
    listObjectsV2: (input) => client.listObjectsV2(input),
    getObject: client.getObject?.bind(client),
    presignGetObject: client.presignGetObject?.bind(client),
  }, { bucket, baseUrl, defaultContentType });
  function urlFor(key: string): string {
    return `https://${host}${objectPath(bucket, key)}`;
  }

  function requireVerified(constraint: "no_overwrite" | "content_length" | "content_length_range"): void {
    if (!verified.has(constraint)) {
      throw new Error(`blob_signed_upload_constraint_unsupported: verify ${constraint} against this GCS configuration before enabling it`);
    }
  }

  const { read, signedReadUrl } = delegate;
  return {
    ...delegate,
    urlFor,

    // Validate here so a rejected key, such as a signed URL, never reaches an error message.
    async exists(key) {
      return delegate.exists(assertObjectKey(key));
    },
    ...(read && { read: async (key: string) => read(assertObjectKey(key)) }),
    ...(signedReadUrl && {
      signedReadUrl: async (key: string, readOptions: { expiresInSeconds: number }) =>
        signedReadUrl(assertObjectKey(key), readOptions),
    }),

    async upload(key, data, uploadOptions) {
      const url = urlFor(key);
      await delegate.upload(key, data, uploadOptions);
      return { url, pathname: key };
    },

    async delete(keyOrUrl) {
      let key = keyOrUrl;
      try {
        if (keyOrUrl.startsWith(`${baseUrl}/`)) {
          if (keyOrUrl.includes("?") || keyOrUrl.includes("#")) throw invalidKey();
          key = keyOrUrl.slice(baseUrl.length + 1).split("/").map(decodeURIComponent).join("/");
          if (urlFor(key) !== keyOrUrl) throw invalidKey();
        } else {
          assertObjectKey(key);
        }
      } catch {
        throw invalidKey();
      }
      await delegate.delete(key);
    },

    async signedUploadUrl(key, request) {
      const path = objectPath(bucket, key);
      const expires = assertSignedUrlExpiry(request.expiresInSeconds);
      const contentType = signedContentType(request.contentType);
      const { contentLengthBytes, maxBytes } = request;
      const noOverwrite = request.noOverwrite ?? request.createOnly;
      for (const flag of [request.noOverwrite, request.createOnly]) {
        if (flag !== undefined && (typeof flag !== "boolean" || flag !== noOverwrite)) {
          throw new Error("blob_signed_upload_no_overwrite_invalid");
        }
      }
      assertLength(contentLengthBytes);
      assertLength(maxBytes);
      if (contentLengthBytes !== undefined && maxBytes !== undefined && contentLengthBytes > maxBytes) {
        throw new Error("blob_signed_upload_length_invalid: contentLengthBytes must fit within maxBytes");
      }

      const headers: Record<string, string> = { "Content-Type": contentType };
      if (noOverwrite) {
        requireVerified("no_overwrite");
        headers["x-goog-if-generation-match"] = "0";
      }
      if (contentLengthBytes !== undefined) {
        requireVerified("content_length");
        headers["Content-Length"] = String(contentLengthBytes);
      } else if (maxBytes !== undefined) {
        requireVerified("content_length_range");
        headers["x-goog-content-length-range"] = `0,${maxBytes}`;
      }

      const canonicalHeaders = Object.keys(headers).map((name): [string, string] => [
        name.toLowerCase(), headers[name]!.replace(/ +/g, " "),
      ]);
      canonicalHeaders.push(["host", host]);
      canonicalHeaders.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
      const names = canonicalHeaders.map(([name]) => name).join(";");
      const lines = canonicalHeaders.map(([name, value]) => `${name}:${value}\n`).join("");
      const timestamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
      const scope = [timestamp.slice(0, 8), ...mode.scope];
      const fields: Record<string, string> = {
        [`${mode.query}-Algorithm`]: algorithm,
        [`${mode.query}-Credential`]: `${accessKeyId}/${scope.join("/")}`,
        [`${mode.query}-Date`]: timestamp,
        [`${mode.query}-Expires`]: String(expires),
        [`${mode.query}-SignedHeaders`]: names,
      };
      if (mode.query === "X-Amz") fields["X-Amz-Content-Sha256"] = unsignedPayload;
      const query = Object.entries(fields).map(([name, value]) => `${encode(name)}=${encode(value)}`).sort().join("&");
      const canonicalRequest = ["PUT", path, query, lines, names, unsignedPayload].join("\n");

      let signature: string;
      try {
        signature = signPut(canonicalRequest, algorithm, timestamp, scope, mode.keyPrefix, secretAccessKey);
      } catch {
        throw signingFailed();
      }
      if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) throw signingFailed();
      return { url: `https://${host}${path}?${query}&${mode.query}-Signature=${signature}`, method: "PUT", headers };
    },
  };
}

function objectPath(bucket: string, key: string): string {
  return `/${bucket}/${assertObjectKey(key).split("/").map(encode).join("/")}`;
}

function assertObjectKey(key: string): string {
  try {
    assertSafeBlobKey(key);
  } catch {
    throw invalidKey();
  }
  // In Unicode mode a matched surrogate is unpaired. Paired surrogates form one code point.
  if (/[\uD800-\uDFFF]/u.test(key)) throw invalidKey();
  // HTTP(S) URLs can omit slashes or start with spaces and still parse as URLs, so delete
  // could not tell such a key from a URL. Refuse it for every operation.
  if (/^ *https?:/i.test(key)) throw invalidKey();
  return key;
}

function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function isHmacInput(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\uD800-\uDFFF]/u.test(value);
}

function signedContentType(value: string): string {
  if (typeof value !== "string" || /[^\x20-\x7e]/.test(value) || value.trim() === "") {
    throw new Error("blob_signed_upload_content_type_invalid");
  }
  return value.trim();
}

function assertLength(value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error("blob_signed_upload_length_invalid: sizes must be nonnegative safe integers");
  }
}

function invalidKey(): Error {
  return new Error("blob_key_invalid");
}

function invalidConfiguration(): Error {
  return new Error("blob_gcs_signing_configuration_invalid");
}

function signingFailed(): Error {
  return new Error("blob_signed_upload_signing_failed");
}
