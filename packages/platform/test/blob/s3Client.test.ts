import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { createS3ClientFromEnv, type S3PresignerSdk, type S3Sdk } from "../../src/blob/s3Client.js";

const sdk = vi.hoisted(() => ({
  loads: 0,
  presignerLoads: 0,
  configs: [] as unknown[],
  sent: [] as Array<{ command: string; input: unknown }>,
  signed: [] as Array<{ client: unknown; command: string; input: unknown; options: unknown }>,
}));

function fakeSdk(options: { includeGetObject?: boolean } = {}): S3Sdk {
  sdk.loads += 1;
  const command = (name: string) => class {
    constructor(public readonly input: unknown) {
      (this as { name?: string }).name = name;
    }
  };
  const base: S3Sdk & { GetObjectCommand?: ReturnType<typeof command> } = {
    S3Client: class {
      constructor(config: unknown) { sdk.configs.push(config); }
      async send(cmd: unknown) {
        const { name, input } = cmd as { name: string; input: unknown };
        sdk.sent.push({ command: name, input });
        return { Contents: [], Body: new Uint8Array([1, 2, 3]) };
      }
    },
    PutObjectCommand: command("put"),
    HeadObjectCommand: command("head"),
    DeleteObjectCommand: command("delete"),
    ListObjectsV2Command: command("list"),
  };
  if (options.includeGetObject !== false) {
    base.GetObjectCommand = command("get");
  }
  return base;
}

function fakePresigner(): S3PresignerSdk {
  sdk.presignerLoads += 1;
  return {
    async getSignedUrl(client, cmd, options) {
      const { name, input } = cmd as { name: string; input: unknown };
      sdk.signed.push({ client, command: name, input, options });
      return `https://signed.example.test/${name}`;
    },
  };
}

describe("default S3 client", () => {
  it("creates no SDK client until the first call, then one client for every call", async () => {
    sdk.loads = 0;
    sdk.presignerLoads = 0;
    sdk.configs.length = 0;
    sdk.sent.length = 0;
    const client = createS3ClientFromEnv({
      BLOB_S3_REGION: "eu-central-1", BLOB_S3_ENDPOINT: "http://127.0.0.1:9000", BLOB_S3_FORCE_PATH_STYLE: "true",
      BLOB_S3_ACCESS_KEY_ID: "access", BLOB_S3_SECRET_ACCESS_KEY: "secret",
    }, fakeSdk, fakePresigner);
    expect(sdk.loads).toBe(0);
    expect(sdk.presignerLoads).toBe(0);
    expect(sdk.configs).toHaveLength(0);
    await client.putObject({ Bucket: "b", Key: "k", Body: Buffer.from("x"), ContentType: "text/plain" });
    await client.headObject({ Bucket: "b", Key: "k" });
    await client.deleteObject({ Bucket: "b", Key: "k" });
    await client.listObjectsV2({ Bucket: "b", Prefix: "p" });
    await client.getObject!({ Bucket: "b", Key: "k" });
    expect(sdk.configs).toEqual([{
      region: "eu-central-1", endpoint: "http://127.0.0.1:9000", forcePathStyle: true,
      credentials: { accessKeyId: "access", secretAccessKey: "secret" },
    }]);
    expect(sdk.sent.map(({ command }) => command)).toEqual(["put", "head", "delete", "list", "get"]);
    expect(sdk.loads).toBe(1);
    expect(sdk.presignerLoads).toBe(0);
    expect(sdk.sent[0]!.input).toEqual({ Bucket: "b", Key: "k", Body: Buffer.from("x"), ContentType: "text/plain" });
  });

  it("defaults the region and leaves credentials to the SDK chain when none are set", async () => {
    sdk.configs.length = 0;
    await createS3ClientFromEnv({}, fakeSdk, fakePresigner).headObject({ Bucket: "b", Key: "k" });
    expect(sdk.configs).toEqual([{ region: "us-east-1", endpoint: undefined, forcePathStyle: false, credentials: undefined }]);
  });

  it("refuses half a credential pair", () => {
    expect(() => createS3ClientFromEnv({ BLOB_S3_ACCESS_KEY_ID: "access" })).toThrow("blob_s3_credentials_incomplete");
    expect(() => createS3ClientFromEnv({ BLOB_S3_SECRET_ACCESS_KEY: "secret" })).toThrow("blob_s3_credentials_incomplete");
  });

  it("configures WHEN_REQUIRED checksums for client and presigner only when BLOB_S3_CHECKSUMS=when_required", async () => {
    sdk.configs.length = 0;
    sdk.signed.length = 0;
    sdk.presignerLoads = 0;
    const client = createS3ClientFromEnv({
      BLOB_S3_REGION: "eu-central-1",
      BLOB_S3_CHECKSUMS: "when_required",
    }, fakeSdk, fakePresigner);
    await client.presignGetObject!({ Bucket: "b", Key: "private/a.pdf" }, { expiresInSeconds: 900 });
    await client.presignPutObject!(
      { Bucket: "b", Key: "private/a.pdf", ContentType: "application/pdf" },
      { expiresInSeconds: 1200 },
    );
    expect(sdk.configs).toEqual([{
      region: "eu-central-1",
      endpoint: undefined,
      forcePathStyle: false,
      credentials: undefined,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    }]);
    expect(sdk.presignerLoads).toBe(1);
    expect(sdk.signed).toHaveLength(2);
    expect(sdk.signed[0]).toMatchObject({
      command: "get",
      input: { Bucket: "b", Key: "private/a.pdf" },
      options: { expiresIn: 900 },
    });
    expect(sdk.signed[1]).toMatchObject({
      command: "put",
      input: { Bucket: "b", Key: "private/a.pdf", ContentType: "application/pdf" },
      options: { expiresIn: 1200, signableHeaders: new Set(["content-type"]) },
    });
    expect("Body" in (sdk.signed[1]!.input as Record<string, unknown>)).toBe(false);
    expect(sdk.signed[0]!.client).toBe(sdk.signed[1]!.client);
    expect(() => createS3ClientFromEnv({ BLOB_S3_CHECKSUMS: "invalid" })).toThrow("blob_s3_checksums_invalid");
  });

  it("uses a presign-only WHEN_REQUIRED client when BLOB_S3_CHECKSUMS is unset while keeping direct calls on SDK defaults", async () => {
    sdk.loads = 0;
    sdk.presignerLoads = 0;
    sdk.configs.length = 0;
    sdk.sent.length = 0;
    sdk.signed.length = 0;
    const client = createS3ClientFromEnv(
      { BLOB_S3_REGION: "eu-central-1", BLOB_S3_ENDPOINT: "http://127.0.0.1:9000", BLOB_S3_FORCE_PATH_STYLE: "true" },
      () => fakeSdk(),
      fakePresigner,
    );
    await client.putObject({ Bucket: "b", Key: "direct.bin", Body: Buffer.from("x") });
    await client.presignPutObject!({ Bucket: "b", Key: "upload.pdf", ContentType: "application/pdf" }, { expiresInSeconds: 900 });
    await client.presignGetObject!({ Bucket: "b", Key: "upload.pdf" }, { expiresInSeconds: 900 });
    expect(sdk.loads).toBe(1);
    expect(sdk.presignerLoads).toBe(1);
    expect(sdk.configs).toEqual([
      { region: "eu-central-1", endpoint: "http://127.0.0.1:9000", forcePathStyle: true, credentials: undefined },
      {
        region: "eu-central-1",
        endpoint: "http://127.0.0.1:9000",
        forcePathStyle: true,
        credentials: undefined,
        requestChecksumCalculation: "WHEN_REQUIRED",
      },
    ]);
    expect(sdk.signed[0]!.client).toBe(sdk.signed[1]!.client);
  });

  it("refuses getObject and presignGetObject when an injected S3Sdk omits GetObjectCommand", async () => {
    const client = createS3ClientFromEnv({}, () => fakeSdk({ includeGetObject: false }), fakePresigner);
    await expect(client.getObject!({ Bucket: "b", Key: "k" })).rejects.toThrow("blob_s3_get_object_command_missing");
    await expect(client.presignGetObject!({ Bucket: "b", Key: "k" }, { expiresInSeconds: 900 }))
      .rejects.toThrow("blob_s3_get_object_command_missing");
  });

  it("passes the exact length and conditional header to the PUT command and signer", async () => {
    sdk.signed.length = 0;
    const input = { Bucket: "b", Key: "k", ContentType: "text/plain", IfNoneMatch: "*", ContentLength: 0 } as const;
    await createS3ClientFromEnv({}, fakeSdk, fakePresigner).presignPutObject!(input, { expiresInSeconds: 900 });
    expect(sdk.signed[0]).toMatchObject({
      command: "put", input,
      options: { expiresIn: 900, signableHeaders: new Set(["content-type", "if-none-match", "content-length"]) },
    });
  });

  it("identifies a missing signing peer as unsupported for a constrained grant", async () => {
    const client = createS3ClientFromEnv({}, fakeSdk, () => {
      throw Object.assign(new Error("Cannot find module '@aws-sdk/s3-request-presigner'"), { code: "MODULE_NOT_FOUND" });
    });
    const input = { Bucket: "b", Key: "k", ContentType: "text/plain" };
    await expect(client.presignPutObject!(input, { expiresInSeconds: 900 })).rejects.toThrow(/^OPENLUP_E_PEER_MISSING:/);
    await expect(client.presignPutObject!({ ...input, ContentLength: 0 }, { expiresInSeconds: 900 }))
      .rejects.toThrow(/^blob_signed_upload_constraint_unsupported:.*@aws-sdk\/s3-request-presigner/);
  });

  it("signs deterministic offline S3 GET and PUT URLs with a fixed clock and omits empty-body checksums regardless of BLOB_S3_CHECKSUMS", () => {
    // Run in a plain Node child process so Node resolves `@aws-sdk/client-s3` and
    // `@aws-sdk/s3-request-presigner` with production conditions rather than Vitest's bundler build.
    const s3Module = new URL("../../src/blob/s3.ts", import.meta.url).href;
    const clientModule = new URL("../../src/blob/s3Client.ts", import.meta.url).href;
    const script = `
      const fixedMs = Date.parse("2035-06-01T12:00:00Z");
      const RealDate = Date;
      globalThis.Date = class FixedDate extends RealDate {
        constructor(...args) { super(...(args.length ? args : [fixedMs])); }
        static now() { return fixedMs; }
      };
      const { createS3BlobStorage } = await import(${JSON.stringify(s3Module)});
      const { createS3ClientFromEnv } = await import(${JSON.stringify(clientModule)});
      const baseEnv = {
        BLOB_S3_REGION: "eu-central-1",
        BLOB_S3_ENDPOINT: "http://127.0.0.1:7070",
        BLOB_S3_FORCE_PATH_STYLE: "true",
        BLOB_S3_ACCESS_KEY_ID: "synthetic-access",
        BLOB_S3_SECRET_ACCESS_KEY: "synthetic-secret",
      };
      const whenRequiredPort = createS3BlobStorage(
        createS3ClientFromEnv({ ...baseEnv, BLOB_S3_CHECKSUMS: "when_required" }),
        { bucket: "objects", baseUrl: "http://127.0.0.1:7070/objects", verifiedSignedUploadConstraints: new Set(["no_overwrite", "content_length"]) },
      );
      const readUrl = await whenRequiredPort.signedReadUrl("private/doc.pdf", { expiresInSeconds: 900 });
      const uploadGrant = await whenRequiredPort.signedUploadUrl("private/doc.pdf", {
        expiresInSeconds: 1200,
        contentType: "application/pdf",
      });
      const defaultPort = createS3BlobStorage(
        createS3ClientFromEnv(baseEnv),
        { bucket: "objects", baseUrl: "http://127.0.0.1:7070/objects" },
      );
      const defaultUploadGrant = await defaultPort.signedUploadUrl("private/doc.pdf", {
        expiresInSeconds: 1200,
        contentType: "application/pdf",
      });
      const emptyGrant = await whenRequiredPort.signedUploadUrl("private/doc.pdf", {
        expiresInSeconds: 1200, contentType: "application/pdf", noOverwrite: true, contentLengthBytes: 0,
      });
      process.stdout.write(JSON.stringify({ readUrl, uploadGrant, defaultUploadGrant, emptyGrant }));
    `;
    const stdout = execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { encoding: "utf8", env: {} },
    );
    const result = JSON.parse(stdout) as {
      readUrl: string;
      uploadGrant: { url: string; method: "PUT"; headers: Record<string, string> };
      defaultUploadGrant: { url: string; method: "PUT"; headers: Record<string, string> };
      emptyGrant: { url: string; method: "PUT"; headers: Record<string, string> };
    };

    const readUrl = new URL(result.readUrl);
    expect(readUrl.origin).toBe("http://127.0.0.1:7070");
    expect(readUrl.pathname).toBe("/objects/private/doc.pdf");
    expect(readUrl.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(readUrl.searchParams.get("X-Amz-Date")).toBe("20350601T120000Z");
    expect(readUrl.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(readUrl.searchParams.get("X-Amz-Credential")).toBe("synthetic-access/20350601/eu-central-1/s3/aws4_request");
    expect(readUrl.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(readUrl.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);

    expect(result.uploadGrant.method).toBe("PUT");
    expect(result.uploadGrant.headers).toEqual({ "Content-Type": "application/pdf" });
    expect(result.defaultUploadGrant).toEqual(result.uploadGrant);
    expect(result.emptyGrant.headers).toEqual({ "Content-Type": "application/pdf", "Content-Length": "0", "If-None-Match": "*" });
    expect(new URL(result.emptyGrant.url).searchParams.get("X-Amz-SignedHeaders"))
      .toBe("content-length;content-type;host;if-none-match");

    for (const grant of [result.uploadGrant, result.defaultUploadGrant]) {
      const putUrl = new URL(grant.url);
      expect(putUrl.origin).toBe("http://127.0.0.1:7070");
      expect(putUrl.pathname).toBe("/objects/private/doc.pdf");
      expect(putUrl.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
      expect(putUrl.searchParams.get("X-Amz-Date")).toBe("20350601T120000Z");
      expect(putUrl.searchParams.get("X-Amz-Expires")).toBe("1200");
      expect(putUrl.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toEqual(["content-type", "host"]);
      expect(putUrl.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
      const putParamNames = [...putUrl.searchParams.keys()].map((name) => name.toLowerCase());
      expect(putParamNames.some((name) => name.startsWith("x-amz-checksum-"))).toBe(false);
      expect(putParamNames).not.toContain("x-amz-sdk-checksum-algorithm");
    }
  });
});
