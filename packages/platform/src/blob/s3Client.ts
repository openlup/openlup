// Default S3 client for the S3-compatible blob capability, built from the environment.
//
// `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` are optional peers: each is loaded on
// the first call that requires it, through Node's own module resolution, so an application that
// never selects S3 (or never mints presigned URLs) needs neither the SDK nor its settings.
// Settings: BLOB_S3_REGION (default us-east-1), BLOB_S3_ENDPOINT (an S3-compatible service;
// path-style addressing follows from BLOB_S3_FORCE_PATH_STYLE=true), BLOB_S3_CHECKSUMS
// (`when_required` sets requestChecksumCalculation and responseChecksumValidation to
// WHEN_REQUIRED on the S3 client; unset keeps the SDK default for direct operations, while
// presigning always uses requestChecksumCalculation: WHEN_REQUIRED so signed upload URLs never
// embed an empty-body checksum), and BLOB_S3_ACCESS_KEY_ID with BLOB_S3_SECRET_ACCESS_KEY (both,
// or neither to use the SDK's default credential chain).

import { createRequire } from "node:module";

import type { S3ObjectClient } from "./s3.js";

type Env = Record<string, string | undefined>;
type S3SendResult = Awaited<ReturnType<S3ObjectClient["listObjectsV2"]>> & {
  Body?:
    | Uint8Array
    | { transformToByteArray(): Promise<Uint8Array> }
    | AsyncIterable<Uint8Array | string>;
};
type S3PresignerClient = { send(command: unknown): Promise<S3SendResult> };

// Keep the public loader shapes pinned to 1.5.1 as the runtime client evolves.
export interface S3Sdk {
  S3Client: new (config: {
    region: string;
    endpoint?: string;
    forcePathStyle: boolean;
    credentials?: { accessKeyId: string; secretAccessKey: string };
  }) => { send(command: unknown): Promise<{ Contents?: Array<{ Key?: string }> }> };
  PutObjectCommand: new (input: {
    Bucket: string;
    Key: string;
    Body: Uint8Array | Buffer;
    ContentType?: string;
  }) => unknown;
  HeadObjectCommand: new (input: { Bucket: string; Key: string }) => unknown;
  DeleteObjectCommand: new (input: { Bucket: string; Key: string }) => unknown;
  ListObjectsV2Command: new (input: { Bucket: string; Prefix?: string }) => unknown;
}

type InternalS3Sdk = Omit<S3Sdk, "S3Client" | "PutObjectCommand" | "ListObjectsV2Command"> & {
  S3Client: new (config: ConstructorParameters<S3Sdk["S3Client"]>[0] & {
    requestChecksumCalculation?: "WHEN_REQUIRED";
    responseChecksumValidation?: "WHEN_REQUIRED";
  }) => S3PresignerClient;
  // Presigned PUT requests omit Body.
  PutObjectCommand: new (input:
    | Parameters<S3ObjectClient["putObject"]>[0]
    | Parameters<NonNullable<S3ObjectClient["presignPutObject"]>>[0]
  ) => unknown;
  ListObjectsV2Command: new (input: Parameters<S3ObjectClient["listObjectsV2"]>[0]) => unknown;
  GetObjectCommand?: new (input: { Bucket: string; Key: string }) => unknown;
};

export interface S3PresignerSdk {
  getSignedUrl(
    client: S3PresignerClient,
    command: unknown,
    options?: {
      expiresIn?: number;
      signableHeaders?: Set<string>;
      signingDate?: Date;
    },
  ): Promise<string>;
}

function setting(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function loadS3Sdk(): S3Sdk {
  return createRequire(import.meta.url)("@aws-sdk/client-s3") as S3Sdk;
}

function loadS3Presigner(): S3PresignerSdk {
  return createRequire(import.meta.url)("@aws-sdk/s3-request-presigner") as S3PresignerSdk;
}

/**
 * Build an `S3ObjectClient` whose SDK client (and optional presigner) are created lazily from the
 * given environment. `loadSdk` and `loadPresigner` replace the peer loaders (tests).
 */
export function createS3ClientFromEnv(
  env: Env,
  loadSdk: () => S3Sdk = loadS3Sdk,
  loadPresigner: () => S3PresignerSdk = loadS3Presigner,
): S3ObjectClient {
  const accessKeyId = setting(env, "BLOB_S3_ACCESS_KEY_ID");
  const secretAccessKey = setting(env, "BLOB_S3_SECRET_ACCESS_KEY");
  if ((accessKeyId === undefined) !== (secretAccessKey === undefined)) {
    throw new Error("blob_s3_credentials_incomplete");
  }
  const checksums = setting(env, "BLOB_S3_CHECKSUMS");
  if (checksums !== undefined && checksums !== "when_required") {
    throw new Error("blob_s3_checksums_invalid");
  }
  let loadedSdk: InternalS3Sdk | null = null;
  let loadedClient: S3PresignerClient | null = null;
  let loadedPresignClient: S3PresignerClient | null = null;
  let loadedPresigner: S3PresignerSdk | null = null;
  const baseConfig = (): ConstructorParameters<InternalS3Sdk["S3Client"]>[0] => ({
    region: setting(env, "BLOB_S3_REGION") ?? "us-east-1",
    endpoint: setting(env, "BLOB_S3_ENDPOINT"),
    forcePathStyle: setting(env, "BLOB_S3_FORCE_PATH_STYLE") === "true",
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
  });
  const connectSdk = async (): Promise<InternalS3Sdk> => {
    if (loadedSdk) return loadedSdk;
    try { loadedSdk = loadSdk() as InternalS3Sdk; } catch (cause) { peerMissing("@aws-sdk/client-s3", cause); }
    return loadedSdk;
  };
  const connect = async () => {
    const sdk = await connectSdk();
    if (!loadedClient) {
      const config = baseConfig();
      if (checksums === "when_required") {
        config.requestChecksumCalculation = "WHEN_REQUIRED";
        config.responseChecksumValidation = "WHEN_REQUIRED";
      }
      loadedClient = new sdk.S3Client(config);
    }
    return { sdk, client: loadedClient };
  };
  const connectPresignClient = async () => {
    if (checksums === "when_required") return connect();
    const sdk = await connectSdk();
    if (!loadedPresignClient) {
      // Presigned uploads sign without a known body; WHEN_REQUIRED prevents the SDK from
      // embedding an empty-body checksum query parameter or header requirement.
      loadedPresignClient = new sdk.S3Client({
        ...baseConfig(),
        requestChecksumCalculation: "WHEN_REQUIRED",
      });
    }
    return { sdk, client: loadedPresignClient };
  };
  const connectPresigner = async (): Promise<S3PresignerSdk> => {
    if (loadedPresigner) return loadedPresigner;
    try { loadedPresigner = loadPresigner(); } catch (cause) { peerMissing("@aws-sdk/s3-request-presigner", cause); }
    return loadedPresigner;
  };
  return {
    async putObject(input) {
      const { sdk, client } = await connect();
      return client.send(new sdk.PutObjectCommand(input));
    },
    async headObject(input) {
      const { sdk, client } = await connect();
      return client.send(new sdk.HeadObjectCommand(input));
    },
    async deleteObject(input) {
      const { sdk, client } = await connect();
      return client.send(new sdk.DeleteObjectCommand(input));
    },
    async listObjectsV2(input) {
      const { sdk, client } = await connect();
      return client.send(new sdk.ListObjectsV2Command(input));
    },
    async getObject(input) {
      const { sdk, client } = await connect();
      if (!sdk.GetObjectCommand) throw new Error("blob_s3_get_object_command_missing");
      return client.send(new sdk.GetObjectCommand(input));
    },
    async presignGetObject(input, options) {
      const { sdk, client } = await connectPresignClient();
      if (!sdk.GetObjectCommand) throw new Error("blob_s3_get_object_command_missing");
      const presigner = await connectPresigner();
      return presigner.getSignedUrl(client, new sdk.GetObjectCommand(input), {
        expiresIn: options.expiresInSeconds,
      });
    },
    async presignPutObject(input, options) {
      // Presigned PUT requests omit Body and explicitly sign Content-Type so the storage server
      // refuses uploads with any other Content-Type header.
      const commandInput: typeof input = { Bucket: input.Bucket, Key: input.Key, ContentType: input.ContentType };
      const signableHeaders = new Set(["content-type"]);
      if (input.IfNoneMatch !== undefined) {
        commandInput.IfNoneMatch = input.IfNoneMatch;
        signableHeaders.add("if-none-match");
      }
      if (input.ContentLength !== undefined) {
        commandInput.ContentLength = input.ContentLength;
        signableHeaders.add("content-length");
      }
      try {
        const { sdk, client } = await connectPresignClient();
        const presigner = await connectPresigner();
        return presigner.getSignedUrl(client, new sdk.PutObjectCommand(commandInput), {
          expiresIn: options.expiresInSeconds,
          signableHeaders,
        });
      } catch (cause) {
        if (signableHeaders.size > 1 && cause instanceof Error && cause.message.startsWith("OPENLUP_E_PEER_MISSING:")) {
          throw new Error(`blob_signed_upload_constraint_unsupported: ${cause.message}`, { cause });
        }
        throw cause;
      }
    },
  };
}

const MISSING_PEER_PATTERNS: Readonly<Record<"@aws-sdk/client-s3" | "@aws-sdk/s3-request-presigner", RegExp>> = {
  "@aws-sdk/client-s3": /^Cannot find (?:package|module) ['"]@aws-sdk\/client-s3['"]/,
  "@aws-sdk/s3-request-presigner": /^Cannot find (?:package|module) ['"]@aws-sdk\/s3-request-presigner['"]/,
};

/** Translate only absence of this optional peer; preserve broken SDKs and other failures. */
function peerMissing(pkg: "@aws-sdk/client-s3" | "@aws-sdk/s3-request-presigner", cause: unknown): never {
  if (cause instanceof Error && "code" in cause
    && (cause.code === "ERR_MODULE_NOT_FOUND" || cause.code === "MODULE_NOT_FOUND")
    && MISSING_PEER_PATTERNS[pkg].test(cause.message)) {
    throw new Error(`OPENLUP_E_PEER_MISSING: ${pkg} is required by the S3 blob capability; install it alongside @openlup/platform`, { cause });
  }
  throw cause;
}
