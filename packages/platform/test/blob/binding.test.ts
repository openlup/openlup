import { describe, expect, it, vi } from "vitest";
import { bindBlobPort } from "../../src/blob/binding.js";
import type { VercelBlobSdk } from "../../src/blob/vercel.js";

const vercelBlob: VercelBlobSdk = { put: vi.fn(), head: vi.fn(), del: vi.fn(), list: vi.fn() };
import type { S3ObjectClient } from "../../src/blob/s3.js";

describe("bindBlobPort", () => {
  it.each([undefined, "https://cdn.example.com"])("uses the same constraint setting with base URL %s", async (baseUrl) => {
    const presignPutObject = vi.fn(async () =>
      "https://signed.example.com/?X-Amz-SignedHeaders=content-length;content-type;host;if-none-match");
    const s3ClientFactory = vi.fn((): S3ObjectClient => ({
      putObject: vi.fn(), headObject: vi.fn(), deleteObject: vi.fn(), listObjectsV2: vi.fn(), presignPutObject,
    }));
    const env = { BLOB_S3_BUCKET: "objects", BLOB_S3_BASE_URL: baseUrl };
    const request = { expiresInSeconds: 900, contentType: "text/plain", noOverwrite: true, contentLengthBytes: 1 };
    const port = bindBlobPort("s3", env, { s3ClientFactory });
    await expect(port!.signedUploadUrl!("file.txt", request)).rejects.toThrow(/blob_signed_upload_constraint_unsupported/);
    expect(presignPutObject).not.toHaveBeenCalled();
    const verified = bindBlobPort("s3", { ...env, BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS: "no_overwrite, content_length" },
      { s3ClientFactory });
    expect((await verified!.signedUploadUrl!("file.txt", request)).headers).toEqual({
      "Content-Type": "text/plain", "If-None-Match": "*", "Content-Length": "1",
    });
    expect((await verified!.signedUploadUrl!("file.txt", {
      expiresInSeconds: 900, contentType: "text/plain",
    })).headers).toEqual({ "Content-Type": "text/plain" });
    expect(presignPutObject).toHaveBeenLastCalledWith(
      { Bucket: "objects", Key: "file.txt", ContentType: "text/plain" }, { expiresInSeconds: 900 },
    );
    expect(() => bindBlobPort("s3", { ...env, BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS: "content-length" }, { s3ClientFactory }))
      .toThrow(/blob_s3_signed_upload_constraints_invalid/);
    expect(s3ClientFactory).toHaveBeenCalledTimes(2);
  });

  it("leaves vercel-blob unbound without its injected SDK", () => {
    expect(bindBlobPort("vercel-blob", {})).toBeNull();
  });

  it("binds the vercel adapter for vercel-blob", () => {
    const port = bindBlobPort("vercel-blob", {}, { vercelBlob });
    expect(port).not.toBeNull();
    // urlFor needs a token; without one it throws — proves it is the vercel adapter.
    expect(() => port!.urlFor("k")).toThrow(/BLOB_READ_WRITE_TOKEN/);
  });

  it("binds the filesystem adapter only when root + base url are set", () => {
    expect(bindBlobPort("filesystem", {})).toBeNull();
    const port = bindBlobPort("filesystem", {
      BLOB_FS_ROOT: "/tmp/blobs",
      BLOB_FS_BASE_URL: "https://files.example.com",
    });
    expect(port).not.toBeNull();
    expect(port!.urlFor("a.png")).toBe("https://files.example.com/a.png");
  });

  it("binds s3 with bucket alone or with an explicit base url, using default client or injected factory", async () => {
    const putObject = vi.fn(() => Promise.resolve({}));
    const factory = vi.fn((): S3ObjectClient => ({
      putObject,
      headObject: () => Promise.resolve({}),
      deleteObject: () => Promise.resolve({}),
      listObjectsV2: () => Promise.resolve({ Contents: [] }),
    }));
    expect(bindBlobPort("s3", { BLOB_S3_BASE_URL: "https://cdn" })).toBeNull();
    // Without BLOB_S3_BASE_URL, urlFor and upload derive the endpoint's path-style address.
    expect(bindBlobPort("s3", { BLOB_S3_BUCKET: "b" })?.urlFor("k")).toBe("https://s3.us-east-1.amazonaws.com/b/k");
    expect(bindBlobPort("s3", { BLOB_S3_BUCKET: "b", BLOB_S3_REGION: "eu-central-1" })?.urlFor("k"))
      .toBe("https://s3.eu-central-1.amazonaws.com/b/k");
    expect(bindBlobPort("s3", { BLOB_S3_BUCKET: "b", BLOB_S3_REGION: "cn-north-1" })?.urlFor("k"))
      .toBe("https://s3.cn-north-1.amazonaws.com.cn/b/k");
    const privateEnv = { BLOB_S3_BUCKET: "b", BLOB_S3_ENDPOINT: "http://127.0.0.1:7070/" };
    const privatePort = bindBlobPort("s3", privateEnv, { s3ClientFactory: factory });
    expect(privatePort?.urlFor("objects/a.txt")).toBe("http://127.0.0.1:7070/b/objects/a.txt");
    expect(await privatePort!.upload("objects/a.txt", Buffer.from("a"))).toEqual({
      url: "http://127.0.0.1:7070/b/objects/a.txt",
      pathname: "objects/a.txt",
    });
    // With BLOB_S3_BASE_URL, explicit bytes are preserved without trimming (released parity).
    const deleteObject = vi.fn(() => Promise.resolve({}));
    const releasedFactory = vi.fn((): S3ObjectClient => ({
      putObject,
      headObject: () => Promise.resolve({}),
      deleteObject,
      listObjectsV2: () => Promise.resolve({ Contents: [] }),
    }));
    const releasedBaseUrl = " https://cdn.example.com/prefix ";
    const releasedPort = bindBlobPort(
      "s3",
      { BLOB_S3_BUCKET: "b", BLOB_S3_BASE_URL: releasedBaseUrl },
      { s3ClientFactory: releasedFactory },
    );
    const expectedUrl = `${releasedBaseUrl}/objects/item.bin`;
    expect(releasedPort?.urlFor("objects/item.bin")).toBe(expectedUrl);
    const uploaded = await releasedPort!.upload("objects/item.bin", Buffer.from("x"));
    expect(uploaded.url).toBe(expectedUrl);
    await releasedPort!.delete(uploaded.url);
    expect(deleteObject).toHaveBeenCalledWith({ Bucket: "b", Key: "objects/item.bin" });

    expect(bindBlobPort("s3", { BLOB_S3_BUCKET: "b", BLOB_S3_BASE_URL: "https://cdn" })?.urlFor("k")).toBe("https://cdn/k");
    const env = { BLOB_S3_BUCKET: "b", BLOB_S3_BASE_URL: "https://cdn" };
    const port = bindBlobPort("s3", env, { s3ClientFactory: factory });
    await port!.upload("objects/b.txt", Buffer.from("b"));
    expect(factory).toHaveBeenCalledTimes(2);
    expect(factory).toHaveBeenLastCalledWith(env);
    expect(putObject).toHaveBeenCalledWith(expect.objectContaining({ Bucket: "b", Key: "objects/b.txt" }));
  });

  it("passes BLOB_S3_BUCKET verbatim on explicit-base bindings, refuses leading/trailing whitespace on bucket-only bindings, and uses verbatim bucket for derived URL and client", async () => {
    // Explicit base URL: pass BLOB_S3_BUCKET verbatim (released parity).
    const explicitBuckets: string[] = [];
    const explicitClient: S3ObjectClient = {
      putObject: vi.fn(async (input) => {
        explicitBuckets.push(input.Bucket);
        return {};
      }),
      headObject: vi.fn(async (input) => {
        explicitBuckets.push(input.Bucket);
        return {};
      }),
      deleteObject: vi.fn(async (input) => {
        explicitBuckets.push(input.Bucket);
        return {};
      }),
      listObjectsV2: vi.fn(async (input) => {
        explicitBuckets.push(input.Bucket);
        return { Contents: [] };
      }),
    };
    const explicitPort = bindBlobPort(
      "s3",
      { BLOB_S3_BUCKET: " example-objects ", BLOB_S3_BASE_URL: "https://cdn.example.com" },
      { s3ClientFactory: () => explicitClient },
    );
    expect(explicitPort).not.toBeNull();
    await explicitPort!.upload("dir/file.txt", Buffer.from("hi"));
    await explicitPort!.exists("dir/file.txt");
    await explicitPort!.list("dir/");
    await explicitPort!.delete("dir/file.txt");
    expect(explicitBuckets).toEqual([
      " example-objects ",
      " example-objects ",
      " example-objects ",
      " example-objects ",
    ]);

    // Bucket-only (derived URL) path: refuse leading or trailing whitespace naming BLOB_S3_BUCKET.
    const unusedFactory = vi.fn();
    for (const badBucket of [" example-objects ", " example-objects", "example-objects ", "   "]) {
      expect(() =>
        bindBlobPort(
          "s3",
          { BLOB_S3_BUCKET: badBucket, BLOB_S3_ENDPOINT: "http://127.0.0.1:7070/" },
          { s3ClientFactory: unusedFactory },
        ),
      ).toThrow(/BLOB_S3_BUCKET/);
    }
    expect(unusedFactory).not.toHaveBeenCalled();

    // Bucket-only (derived URL) path with valid bucket: same verbatim value for URL and client.
    const receivedBuckets: string[] = [];
    const recordingClient: S3ObjectClient = {
      putObject: vi.fn(async (input) => {
        receivedBuckets.push(input.Bucket);
        return {};
      }),
      headObject: vi.fn(async (input) => {
        receivedBuckets.push(input.Bucket);
        return {};
      }),
      deleteObject: vi.fn(async (input) => {
        receivedBuckets.push(input.Bucket);
        return {};
      }),
      listObjectsV2: vi.fn(async (input) => {
        receivedBuckets.push(input.Bucket);
        return { Contents: [] };
      }),
      getObject: vi.fn(async (input) => {
        receivedBuckets.push(input.Bucket);
        return { Body: new Uint8Array([1]) };
      }),
      presignGetObject: vi.fn(async (input) => {
        receivedBuckets.push(input.Bucket);
        return `http://127.0.0.1:7070/${input.Bucket}/${input.Key}?sig=get`;
      }),
      presignPutObject: vi.fn(async (input) => {
        receivedBuckets.push(input.Bucket);
        return `http://127.0.0.1:7070/${input.Bucket}/${input.Key}?sig=put`;
      }),
    };

    const port = bindBlobPort(
      "s3",
      { BLOB_S3_BUCKET: "example-objects", BLOB_S3_ENDPOINT: "http://127.0.0.1:7070/" },
      { s3ClientFactory: () => recordingClient },
    );
    expect(port).not.toBeNull();
    expect(port!.urlFor("dir/file.txt")).toBe("http://127.0.0.1:7070/example-objects/dir/file.txt");

    const uploaded = await port!.upload("dir/file.txt", Buffer.from("hi"));
    expect(uploaded.url).toBe("http://127.0.0.1:7070/example-objects/dir/file.txt");
    await port!.exists("dir/file.txt");
    await port!.list("dir/");
    await port!.read!("dir/file.txt");
    await port!.signedReadUrl!("dir/file.txt", { expiresInSeconds: 900 });
    await port!.signedUploadUrl!("dir/file.txt", {
      expiresInSeconds: 900,
      contentType: "text/plain",
    });
    await port!.delete(uploaded.url);

    expect(receivedBuckets).toHaveLength(7);
    expect(receivedBuckets.every((bucket) => bucket === "example-objects")).toBe(true);
  });

  it("binds supabase storage only with the injected storage client factory and bucket", async () => {
    const upload = vi.fn(async () => ({ data: {}, error: null }));
    const supabaseStorageClient = vi.fn(() => ({
      storage: { from: vi.fn(() => ({ upload, remove: vi.fn(), list: vi.fn(), getPublicUrl: (path: string) => ({ data: { publicUrl: `https://data.example.test/${path}` } }) })) },
    }));
    const env = { BLOB_SUPABASE_BUCKET: "objects" };
    expect(bindBlobPort("supabase", env)).toBeNull();
    expect(bindBlobPort("supabase", { ...env, BLOB_SUPABASE_BUCKET: "" }, { supabaseStorageClient })).toBeNull();
    expect(bindBlobPort("supabase", {}, { supabaseStorageClient })).toBeNull();
    expect(supabaseStorageClient).not.toHaveBeenCalled();
    const port = bindBlobPort("supabase", env, { supabaseStorageClient });
    expect(port!.signedUploadUrl).toBeUndefined();
    await port!.upload("a.txt", Buffer.from("a"));
    expect(supabaseStorageClient).toHaveBeenCalledExactlyOnceWith();
    expect(supabaseStorageClient.mock.results[0]!.value.storage.from).toHaveBeenCalledWith("objects");
    expect(upload).toHaveBeenCalledOnce();
  });

  it("returns null for unknown kinds", () => {
    expect(bindBlobPort("nonsense", {})).toBeNull();
  });
});
