import { describe, expect, it, vi } from "vitest";
import {
  createS3BlobStorage,
  type S3ObjectClient,
} from "../../src/blob/s3.js";
import { runBlobPortContract } from "./blobPortContract.testFixtures.js";

// In-memory S3-compatible fake matching the full structural client (including optional private ops).
function makeFakeS3(): S3ObjectClient {
  const objects = new Map<string, Uint8Array>();
  return {
    putObject(input) {
      objects.set(input.Key, new Uint8Array(input.Body));
      return Promise.resolve({});
    },
    headObject(input) {
      if (!objects.has(input.Key)) return Promise.reject(Object.assign(new Error(), { name: "NotFound" }));
      return Promise.resolve({});
    },
    deleteObject(input) {
      objects.delete(input.Key);
      return Promise.resolve({});
    },
    listObjectsV2(input) {
      const keys = [...objects.keys()].filter((key) => !input.Prefix || key.startsWith(input.Prefix)).reverse();
      const offset = Number(input.ContinuationToken ?? 0);
      const next = offset + 1_000;
      return Promise.resolve({
        Contents: keys.slice(offset, next).map((Key) => ({ Key })),
        IsTruncated: next < keys.length,
        NextContinuationToken: next < keys.length ? String(next) : undefined,
      });
    },
    getObject(input) {
      const bytes = objects.get(input.Key);
      if (!bytes) {
        return Promise.reject(Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" }));
      }
      return Promise.resolve({
        Body: { transformToByteArray: () => Promise.resolve(new Uint8Array(bytes)) },
      });
    },
    presignGetObject(input, options) {
      return Promise.resolve(
        `https://signed.example.com/${input.Bucket}/${input.Key}?op=get&expires=${options.expiresInSeconds}`,
      );
    },
    presignPutObject(input, options) {
      return Promise.resolve(
        `https://signed.example.com/${input.Bucket}/${input.Key}?op=put&ct=${encodeURIComponent(input.ContentType)}&expires=${options.expiresInSeconds}`,
      );
    },
  };
}

function makeMinimalFakeS3(): S3ObjectClient {
  return {
    putObject: () => Promise.resolve({}),
    headObject: () => Promise.resolve({}),
    deleteObject: () => Promise.resolve({}),
    listObjectsV2: () => Promise.resolve({ Contents: [] }),
  };
}

const BASE = "https://cdn.example.com";

describe("s3 blob storage", () => {
  runBlobPortContract("s3", () =>
    createS3BlobStorage(makeFakeS3(), { bucket: "openlup-blobs", baseUrl: BASE }),
  );

  it("urlFor builds a base-url public link", () => {
    const blob = createS3BlobStorage(makeFakeS3(), { bucket: "openlup-blobs", baseUrl: `${BASE}/` });
    expect(blob.urlFor("objects/x.png")).toBe(`${BASE}/objects/x.png`);
  });

  it("upload passes bucket/key/content-type to putObject", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client: S3ObjectClient = {
      ...makeFakeS3(),
      putObject(input) {
        calls.push(input);
        return Promise.resolve({});
      },
    };
    const blob = createS3BlobStorage(client, { bucket: "openlup-blobs", baseUrl: BASE });
    await blob.upload("objects/x.png", Buffer.from("x"), { contentType: "image/png" });
    expect(calls[0]).toMatchObject({
      Bucket: "openlup-blobs",
      Key: "objects/x.png",
      ContentType: "image/png",
    });
  });

  it.each([{ $metadata: { httpStatusCode: 404 } }, { name: "NoSuchKey" }, { name: "NotFound" }])(
    "exists recognizes missing objects (%j)", async (error) => {
      const blob = createS3BlobStorage({ ...makeFakeS3(), headObject: () => Promise.reject(error) },
        { bucket: "openlup-blobs", baseUrl: BASE });
      expect(await blob.exists("objects/missing.png")).toBe(false);
    },
  );

  it.each([
    { name: "NotFound", $metadata: { httpStatusCode: 403 } }, { name: "TimeoutError" },
    { name: "SlowDown", $metadata: { httpStatusCode: 503 } },
    { name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } },
  ])("exists preserves provider failures (%j)", async (error) => {
    const blob = createS3BlobStorage({ ...makeFakeS3(), headObject: () => Promise.reject(error) },
      { bucket: "openlup-blobs", baseUrl: BASE });
    await expect(blob.exists("objects/missing.png")).rejects.toMatchObject({
      message: "blob_exists_unavailable", cause: error,
    });
  });

  it.each([
    [true, undefined], [true, ""], [true, "same"], [true, 123], [undefined, "next"],
  ])("list refuses invalid continuation with IsTruncated=%s and token %s", async (IsTruncated, NextContinuationToken) => {
    const page = { Contents: [{ Key: "z" }], IsTruncated, NextContinuationToken };
    const listObjectsV2 = vi.fn().mockResolvedValueOnce(page)
      .mockResolvedValueOnce(NextContinuationToken === "same" ? page : { Contents: [] })
      .mockRejectedValue(new Error("unexpected third page"));
    const blob = createS3BlobStorage({ ...makeFakeS3(), listObjectsV2 }, { bucket: "openlup-blobs", baseUrl: BASE });
    await expect(blob.list()).rejects.toMatchObject({ message: "blob_list_pagination_invalid" });
    expect(listObjectsV2).toHaveBeenCalledTimes(NextContinuationToken === "same" ? 2 : 1);
  });

  it("delete strips a full public url to the object key", async () => {
    const client = makeFakeS3();
    const blob = createS3BlobStorage(client, { bucket: "openlup-blobs", baseUrl: BASE });
    await blob.upload("objects/del.png", Buffer.from("d"));
    await blob.delete(`${BASE}/objects/del.png`);
    expect(await blob.exists("objects/del.png")).toBe(false);
  });

  it("declares none of read, signedReadUrl or signedUploadUrl when the client omits optional members", () => {
    const blob = createS3BlobStorage(makeMinimalFakeS3(), { bucket: "openlup-blobs", baseUrl: BASE });
    expect("read" in blob).toBe(false);
    expect("signedReadUrl" in blob).toBe(false);
    expect("signedUploadUrl" in blob).toBe(false);
    expect(blob.read).toBeUndefined();
    expect(blob.signedReadUrl).toBeUndefined();
    expect(blob.signedUploadUrl).toBeUndefined();
  });

  it("declares each private operation only when its corresponding client member exists", () => {
    const onlyRead = createS3BlobStorage(
      { ...makeMinimalFakeS3(), getObject: async () => ({ Body: new Uint8Array([1]) }) },
      { bucket: "openlup-blobs", baseUrl: BASE },
    );
    expect(typeof onlyRead.read).toBe("function");
    expect("signedReadUrl" in onlyRead).toBe(false);
    expect("signedUploadUrl" in onlyRead).toBe(false);

    const onlySignedRead = createS3BlobStorage(
      { ...makeMinimalFakeS3(), presignGetObject: async () => "https://signed.example.com/get" },
      { bucket: "openlup-blobs", baseUrl: BASE },
    );
    expect("read" in onlySignedRead).toBe(false);
    expect(typeof onlySignedRead.signedReadUrl).toBe("function");
    expect("signedUploadUrl" in onlySignedRead).toBe(false);

    const onlySignedUpload = createS3BlobStorage(
      { ...makeMinimalFakeS3(), presignPutObject: async () => "https://signed.example.com/put" },
      { bucket: "openlup-blobs", baseUrl: BASE },
    );
    expect("read" in onlySignedUpload).toBe(false);
    expect("signedReadUrl" in onlySignedUpload).toBe(false);
    expect(typeof onlySignedUpload.signedUploadUrl).toBe("function");
  });

  it("read handles Uint8Array and AsyncIterable bodies, returns null on 404, and rethrows other errors", async () => {
    const rawBlob = createS3BlobStorage(
      { ...makeMinimalFakeS3(), getObject: async () => ({ Body: new Uint8Array([7, 8, 9]) }) },
      { bucket: "openlup-blobs", baseUrl: BASE },
    );
    expect(Array.from((await rawBlob.read!("a.bin")) ?? [])).toEqual([7, 8, 9]);

    const streamBlob = createS3BlobStorage(
      {
        ...makeMinimalFakeS3(),
        getObject: async () => ({
          Body: (async function* () {
            yield Buffer.from("hel");
            yield "lo";
          })(),
        }),
      },
      { bucket: "openlup-blobs", baseUrl: BASE },
    );
    expect(Buffer.from((await streamBlob.read!("b.txt")) ?? []).toString("utf8")).toBe("hello");

    const notFound404 = createS3BlobStorage(
      {
        ...makeMinimalFakeS3(),
        getObject: async () => {
          throw Object.assign(new Error("Missing"), { $metadata: { httpStatusCode: 404 } });
        },
      },
      { bucket: "openlup-blobs", baseUrl: BASE },
    );
    expect(await notFound404.read!("missing.txt")).toBeNull();

    const denied = Object.assign(new Error("AccessDenied"), {
      name: "AccessDenied",
      $metadata: { httpStatusCode: 403 },
    });
    const deniedBlob = createS3BlobStorage(
      { ...makeMinimalFakeS3(), getObject: async () => { throw denied; } },
      { bucket: "openlup-blobs", baseUrl: BASE },
    );
    await expect(deniedBlob.read!("secret.txt")).rejects.toBe(denied);

    const noSuchBucket = Object.assign(new Error("The specified bucket does not exist"), {
      name: "NoSuchBucket",
      Code: "NoSuchBucket",
      $metadata: { httpStatusCode: 404 },
    });
    const missingBucketBlob = createS3BlobStorage(
      { ...makeMinimalFakeS3(), getObject: async () => { throw noSuchBucket; } },
      { bucket: "missing-bucket", baseUrl: BASE },
    );
    await expect(missingBucketBlob.read!("any.txt")).rejects.toBe(noSuchBucket);

    const noSuchBucketCodeOnly = Object.assign(new Error("Bucket missing"), {
      Code: "NoSuchBucket",
      $metadata: { httpStatusCode: 404 },
    });
    const missingBucketCodeOnlyBlob = createS3BlobStorage(
      { ...makeMinimalFakeS3(), getObject: async () => { throw noSuchBucketCodeOnly; } },
      { bucket: "missing-bucket", baseUrl: BASE },
    );
    await expect(missingBucketCodeOnlyBlob.read!("any.txt")).rejects.toBe(noSuchBucketCodeOnly);
  });

  it("rejects unsafe blob keys across upload, exists, delete, read, signed URLs, and urlFor while allowing nested keys", async () => {
    const client = makeFakeS3();
    const blob = createS3BlobStorage(client, { bucket: "openlup-blobs", baseUrl: BASE });
    const invalidKeys = [
      "",
      "/leading/slash.pdf",
      "trailing/slash/",
      ".",
      "..",
      "../secret",
      "a/../b",
      "a/./b",
      "a//b",
      "a\\b",
      "orders/label.pdf?download=1",
      "orders/label.pdf#frag",
      "orders/\u0000label.pdf",
      "orders/\nlabel.pdf",
      "orders/\u007flabel.pdf",
    ];

    for (const badKey of invalidKeys) {
      expect(() => blob.urlFor(badKey)).toThrow("blob_key_invalid");
      await expect(blob.upload(badKey, Buffer.from("x"))).rejects.toThrow("blob_key_invalid");
      await expect(blob.exists(badKey)).rejects.toThrow("blob_key_invalid");
      await expect(blob.delete(badKey)).rejects.toThrow("blob_key_invalid");
      await expect(blob.read!(badKey)).rejects.toThrow("blob_key_invalid");
      await expect(blob.signedReadUrl!(badKey, { expiresInSeconds: 60 })).rejects.toThrow("blob_key_invalid");
      await expect(
        blob.signedUploadUrl!(badKey, { expiresInSeconds: 60, contentType: "application/pdf" }),
      ).rejects.toThrow("blob_key_invalid");
    }

    const nestedKey = "orders/2026/label-1.pdf";
    await blob.upload(nestedKey, Buffer.from("%PDF"), { contentType: "application/pdf" });
    expect(await blob.exists(nestedKey)).toBe(true);
    expect(Buffer.from((await blob.read!(nestedKey)) ?? []).toString("utf8")).toBe("%PDF");
    await blob.delete(nestedKey);
    expect(await blob.exists(nestedKey)).toBe(false);
  });
});
