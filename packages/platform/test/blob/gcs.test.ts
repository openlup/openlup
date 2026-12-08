import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindBlobPort } from "@openlup/platform/blob";
import type { S3ObjectClient } from "@openlup/platform/blob";
import {
  createGcsBlobStorage,
  type GcsBlobOptions,
  type GcsSignedUploadOptions,
} from "@openlup/platform/blob/gcs";
import { createBundleComposer } from "@openlup/platform/composition";

import { signPut } from "../../dist/blob/gcs/signPut.js";
import { runBlobPortContract } from "./blobPortContract.testFixtures.js";

vi.mock(import("../../dist/blob/gcs/signPut.js"), async (load) => {
  const { signPut: realSignPut } = await load();
  return { signPut: vi.fn(realSignPut) };
});

const bucket = "fixture-bucket";
const pair = { accessKeyId: "fixture-access", secretAccessKey: "fixture-secret" };
const origin = "https://storage.googleapis.com";
const key = "reports/size 4 + café%!.bin";
const path = "/fixture-bucket/reports/size%204%20%2B%20caf%C3%A9%25%21.bin";
const clock = "2035-06-01T12:00:00Z";
const date = "20350601T120000Z";
const defaults = { expiresInSeconds: 300, contentType: "application/octet-stream" };
const createOnly = { "x-goog-if-generation-match": "0" };
const allConstraints = ["no_overwrite", "content_length", "content_length_range"] as const;
const modes = [
  {
    algorithm: "GOOG4-HMAC-SHA256",
    family: "X-Goog",
    prefix: "GOOG4",
    scope: "20350601/auto/storage/goog4_request",
    range: "7d7457bfb402d16f479d6e751ebd8f47359b2cb2e7402174ddbf87dc1acf803f",
    exact: "ec729730d3d3aab4b60c174e48e81873dcd5222c40d042699c6b3854fd519dbe",
  },
  {
    algorithm: "AWS4-HMAC-SHA256",
    family: "X-Amz",
    prefix: "AWS4",
    scope: "20350601/us-east-1/storage/aws4_request",
    range: "7947402e39a882a071c48469d980c908308e5e4dc8e5c99507e6b2ae3424d276",
    exact: "87fe7e24ba9067b8623a8ac62da49fbbde5d192655ecac593ceb4d742cd78461",
  },
] as const;

type Mode = typeof modes[number];
type WireRequest = { url: string; method: string; headers: Record<string, string> };

function verifies({ url, method, headers }: WireRequest, mode: Mode, secret = pair.secretAccessKey): boolean {
  const target = new URL(url);
  const fields = target.searchParams;
  const signature = fields.get(`${mode.family}-Signature`);
  fields.delete(`${mode.family}-Signature`);
  const query = fields.toString()
    .replaceAll("+", "%20").replaceAll("*", "%2A").replaceAll("%7E", "~")
    .split("&").sort().join("&");
  const names = fields.get(`${mode.family}-SignedHeaders`)!;
  const values = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  values.set("host", target.host);
  const lines = names.split(";").map((name) => {
    const value = values.get(name);
    return value === undefined ? null : `${name}:${value.trim().replace(/ +/g, " ")}\n`;
  });
  if (lines.includes(null)) return false;
  const canonical = [method, target.pathname, query, lines.join(""), names, "UNSIGNED-PAYLOAD"].join("\n");
  const digest = createHash("sha256").update(canonical).digest("hex");
  const scope = fields.get(`${mode.family}-Credential`)!.split("/").slice(1);
  let derivedKey = Buffer.from(mode.prefix + secret);
  for (const component of scope) derivedKey = createHmac("sha256", derivedKey).update(component).digest();
  return createHmac("sha256", derivedKey).update([
    fields.get(`${mode.family}-Algorithm`), fields.get(`${mode.family}-Date`), scope.join("/"), digest,
  ].join("\n")).digest("hex") === signature;
}

function xmlClient() {
  const objects = new Map<string, Uint8Array>();
  function get(key: string) {
    const bytes = objects.get(key);
    if (!bytes) throw Object.assign(new Error("Fixture object is absent"), { name: "NoSuchKey" });
    return bytes;
  }
  const client = {
    putObject: vi.fn(async ({ Key, Body }) => { objects.set(Key, Uint8Array.from(Body)); }),
    headObject: vi.fn(async ({ Key }) => get(Key)),
    deleteObject: vi.fn(async ({ Key }) => { objects.delete(Key); }),
    getObject: vi.fn(async ({ Key }) => ({ Body: get(Key) })),
    presignGetObject: vi.fn(async () => `${origin}/fixture-read`),
    presignPutObject: vi.fn(async () => "https://fixture.invalid/legacy"),
    listObjectsV2: vi.fn(async ({ Prefix = "", ContinuationToken }) => {
      const keys = [...objects.keys()].filter((key) => key.startsWith(Prefix)).reverse();
      const start = Number(ContinuationToken ?? 0);
      const end = start + 1_000;
      return {
        Contents: keys.slice(start, end).map((Key) => ({ Key })),
        IsTruncated: end < keys.length,
        NextContinuationToken: end < keys.length ? String(end) : undefined,
      };
    }),
  } satisfies S3ObjectClient;
  return { client, objects };
}

function options(algorithm: Mode["algorithm"] = modes[0].algorithm): GcsBlobOptions {
  return { bucket, signing: { algorithm, ...pair }, verifiedSignedUploadConstraints: new Set(allConstraints) };
}

function expectUnused(client: ReturnType<typeof xmlClient>["client"]) {
  for (const operation of Object.values(client)) expect(operation).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(clock));
  vi.mocked(signPut).mockReset();
});

afterEach(() => vi.useRealTimers());

describe.each(modes)("$algorithm", (mode) => {
  it.each(["range", "exact"] as const)("GCS-1 signs the combined %s vector and binds the wire request", async (size) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, options(mode.algorithm));
    const grant = await blob.signedUploadUrl(key, {
      ...defaults, noOverwrite: true, ...(size === "range" ? { maxBytes: 4 } : { contentLengthBytes: 4 }),
    });
    const target = new URL(grant.url);
    const sizeHeader = size === "range" ? "x-goog-content-length-range" : "Content-Length";
    const names = ["content-type", "host", "x-goog-if-generation-match", sizeHeader.toLowerCase()].sort().join(";");
    expect(grant.method).toBe("PUT");
    expect(target.origin).toBe(origin);
    expect(target.pathname).toBe(path);
    expect(grant.headers).toEqual({ "Content-Type": defaults.contentType, ...createOnly, [sizeHeader]: size === "range" ? "0,4" : "4" });
    const expectedQuery = Object.entries({
      Algorithm: mode.algorithm,
      Credential: `${pair.accessKeyId}/${mode.scope}`,
      Date: date,
      Expires: "300",
      SignedHeaders: names,
      Signature: mode[size],
    }).map(([field, value]) => [`${mode.family}-${field}`, value]);
    if (mode.prefix === "AWS4") expectedQuery.push(["X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD"]);
    expect([...target.searchParams].sort()).toEqual(expectedQuery.sort());
    expect(grant.url.split("?")[1]?.split("&").slice(0, -1)).toEqual(grant.url.split("?")[1]?.split("&").slice(0, -1).sort());
    expect(verifies(grant, mode)).toBe(true);
    for (const name of Object.keys(grant.headers)) {
      expect(verifies({ ...grant, headers: { ...grant.headers, [name]: "changed" } }, mode)).toBe(false);
      const headers = { ...grant.headers };
      delete headers[name];
      expect(verifies({ ...grant, headers }, mode)).toBe(false);
    }
    expect(verifies({ ...grant, method: "POST" }, mode)).toBe(false);
    expect(verifies({ ...grant, url: grant.url.replace(path, "/fixture-bucket/other.bin") }, mode)).toBe(false);
    target.searchParams.set(`${mode.family}-Algorithm`, "different");
    expect(verifies({ ...grant, url: target.href }, mode)).toBe(false);
    expectUnused(client);
  });

  const selections: Array<[Partial<GcsSignedUploadOptions>, Record<string, string>]> = [
    [{ noOverwrite: true }, createOnly],
    [{ createOnly: true }, createOnly],
    [{ noOverwrite: true, createOnly: true }, createOnly],
    [{ maxBytes: 0 }, { "x-goog-content-length-range": "0,0" }],
    [{ maxBytes: 4 }, { "x-goog-content-length-range": "0,4" }],
    [{ contentLengthBytes: 0 }, { "Content-Length": "0" }],
    [{ contentLengthBytes: 4 }, { "Content-Length": "4" }],
    [{ maxBytes: 4, contentLengthBytes: 3 }, { "Content-Length": "3" }],
    [{}, {}],
    [{ noOverwrite: false }, {}],
    [{ createOnly: false }, {}],
  ];

  it.each(selections)("GCS-2 signs only the selected constraints for %j", async (requested, extra) => {
    const { client } = xmlClient();
    const grant = await createGcsBlobStorage(client, options(mode.algorithm)).signedUploadUrl(key, { ...defaults, ...requested });
    expect(grant.headers).toEqual({ "Content-Type": defaults.contentType, ...extra });
    const signedNames = ["host", ...Object.keys(grant.headers).map((name) => name.toLowerCase())].sort();
    expect(new URL(grant.url).searchParams.get(`${mode.family}-SignedHeaders`)).toBe(signedNames.join(";"));
    expect(verifies(grant, mode)).toBe(true);
    expectUnused(client);
  });
});

it("GCS-2 captures the AWS4 configuration and permits an attested exact fallback", async () => {
  const { client } = xmlClient();
  const mode = modes[1];
  const attestation = new Set<typeof allConstraints[number]>(["no_overwrite", "content_length"]);
  const config = { ...options(mode.algorithm), verifiedSignedUploadConstraints: attestation };
  const blob = createGcsBlobStorage(client, config);
  const capped = { ...defaults, noOverwrite: true, maxBytes: 4 };
  const exact = { ...capped, contentLengthBytes: 3 };
  await expect(blob.signedUploadUrl(key, capped)).rejects.toThrow("verify content_length_range");
  const grant = await blob.signedUploadUrl(key, exact);
  expect(grant.headers).toEqual({ "Content-Type": defaults.contentType, ...createOnly, "Content-Length": "3" });

  config.bucket = "mutated-bucket";
  Object.assign(config.signing, { algorithm: modes[0].algorithm, accessKeyId: "mutated-access", secretAccessKey: "mutated-secret" });
  config.signing = { algorithm: modes[0].algorithm, accessKeyId: "replacement-access", secretAccessKey: "replacement-secret" };
  attestation.clear();
  attestation.add("content_length_range");
  const repeated = await blob.signedUploadUrl(key, exact);
  expect(repeated).toEqual(grant);
  const target = new URL(repeated.url);
  expect(target.origin).toBe(origin);
  expect(target.pathname).toBe(path);
  expect(target.searchParams.get("X-Amz-Credential")).toBe(`${pair.accessKeyId}/${mode.scope}`);
  expect(verifies(repeated, mode)).toBe(true);
  await expect(blob.signedUploadUrl(key, capped)).rejects.toThrow("verify content_length_range");
  expectUnused(client);
});

describe("GCS-3 fails closed", () => {
  it.each([
    { bucket: "" }, { bucket: "UPPER" }, { bucket: "a/b" }, { bucket: "-bucket" },
    { bucket: "bucket_" }, { bucket: "bucket\n" }, { bucket: "bucket%20" },
    { signing: undefined }, { signing: { ...pair, algorithm: "other" } },
    { signing: { algorithm: modes[0].algorithm, secretAccessKey: pair.secretAccessKey } },
    { signing: { algorithm: modes[0].algorithm, accessKeyId: pair.accessKeyId } },
    { signing: { ...options().signing, secretAccessKey: "" } },
    { signing: { ...options().signing, accessKeyId: " " } },
    ...modes.map(({ algorithm }) => ({ signing: { ...options(algorithm).signing, accessKeyId: "fixture/extra" } })),
    { verifiedSignedUploadConstraints: new Set(["content_length", "other"]) },
  ])("rejects invalid factory input %#", (override) => {
    const { client } = xmlClient();
    expect(() => createGcsBlobStorage(client, { ...options(), ...override } as GcsBlobOptions))
      .toThrow(/^blob_gcs_signing_configuration_invalid$/);
    expect(signPut).not.toHaveBeenCalled();
    expectUnused(client);
  });

  const invalidRequests = [
    ["unsafe key", "../bad", {}, "blob_key_invalid"],
    ["lone high surrogate", "reports/\ud800.bin", {}, "blob_key_invalid"],
    ["lone low surrogate", "reports/\udc00.bin", {}, "blob_key_invalid"],
    ["expiry", key, { expiresInSeconds: 604_801 }, "blob_signed_url_expiry_invalid"],
    ["nonboolean overwrite", key, { noOverwrite: "true" }, "blob_signed_upload_no_overwrite_invalid"],
    ["nonboolean create-only", key, { createOnly: "true" }, "blob_signed_upload_no_overwrite_invalid"],
    ["conflicting create-only", key, { createOnly: false }, "blob_signed_upload_no_overwrite_invalid"],
    ["control character", key, { contentType: "text/plain\t" }, "blob_signed_upload_content_type_invalid"],
    ["non-ASCII parameter", key, { contentType: 'text/plain; name="☃"' }, "blob_signed_upload_content_type_invalid"],
    ["spaces only", key, { contentType: "   " }, "blob_signed_upload_content_type_invalid"],
    ["non-string content type", key, { contentType: ["text/plain"] }, "blob_signed_upload_content_type_invalid"],
    ["length above cap", key, { maxBytes: 0, contentLengthBytes: 1 }, "blob_signed_upload_length_invalid"],
  ] as const;

  it.each(invalidRequests)("rejects %s before verification or signing", async (_case, input, override, code) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, { ...options(), verifiedSignedUploadConstraints: new Set() });
    await expect(blob.signedUploadUrl(input, { ...defaults, noOverwrite: true, ...override } as GcsSignedUploadOptions)).rejects.toThrow(code);
    expect(signPut).not.toHaveBeenCalled();
    expectUnused(client);
  });

  it.each(["signedUploadUrl", "urlFor", "upload", "exists", "read", "signedReadUrl"] as const)("redacts a signed PUT URL passed to %s as a raw key", async (operation) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, options());
    const { url } = await blob.signedUploadUrl(key, defaults);
    const signature = new URL(url).searchParams.get("X-Goog-Signature")!;
    vi.mocked(signPut).mockClear();

    const useAsKey = {
      signedUploadUrl: () => blob.signedUploadUrl(url, defaults),
      urlFor: () => blob.urlFor(url),
      upload: () => blob.upload(url, new Uint8Array()),
      exists: () => blob.exists(url),
      read: () => blob.read!(url),
      signedReadUrl: () => blob.signedReadUrl!(url, { expiresInSeconds: 1 }),
    };
    const error = await Promise.resolve().then(async () => useAsKey[operation]()).catch((reason: unknown) => reason);
    expectRedactedError(error, "blob_key_invalid", [url, signature]);
    expect(signPut).not.toHaveBeenCalled();
    expectUnused(client);
  });

  it.each(["maxBytes", "contentLengthBytes"] as const)("rejects every malformed %s class", async (field) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, options());
    for (const value of [-1, 0.5, "0", null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(blob.signedUploadUrl(key, { ...defaults, [field]: value })).rejects.toThrow("blob_signed_upload_length_invalid");
    }
    expect(signPut).not.toHaveBeenCalled();
    expectUnused(client);
  });

  it.each([
    [undefined, { noOverwrite: true }, "no_overwrite"],
    [undefined, { createOnly: true }, "no_overwrite"],
    [[], { contentLengthBytes: 0 }, "content_length"],
    [[], { maxBytes: 0 }, "content_length_range"],
    [["no_overwrite"], { noOverwrite: true, maxBytes: 4 }, "content_length_range"],
    [["content_length"], { noOverwrite: true, contentLengthBytes: 4 }, "no_overwrite"],
  ] as const)("refuses unverified constraints %#", async (verified, request, missing) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, { ...options(), verifiedSignedUploadConstraints: verified && new Set(verified) });
    await expect(blob.signedUploadUrl(key, { ...defaults, ...request })).rejects.toThrow(
      `blob_signed_upload_constraint_unsupported: verify ${missing}`,
    );
    expect(signPut).not.toHaveBeenCalled();
    expectUnused(client);
  });

  it("allows an unconstrained grant without verification and signs canonical spaces", async () => {
    const { client } = xmlClient();
    const secretAccessKey = `${pair.secretAccessKey}/suffix`;
    const blob = createGcsBlobStorage(client, { bucket, signing: { ...options().signing, secretAccessKey } });
    const contentType = 'text/plain; name="x  y"';
    const grant = await blob.signedUploadUrl(key, { ...defaults, contentType: `  ${contentType}  ` });
    expect(grant.headers).toEqual({ "Content-Type": contentType });
    expect(verifies(grant, modes[0], secretAccessKey)).toBe(true);
    expectUnused(client);
  });

  const secretSentinel = "fixture-error-secret";
  const urlSentinel = "https://fixture.invalid/?Signature=fixture-error-url";

  it.each([
    () => undefined,
    () => "A".repeat(64),
    () => urlSentinel,
    () => { throw new Error(secretSentinel, { cause: new Error(urlSentinel) }); },
  ])("redacts a missing, malformed or throwing signer result %#", async (failure) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, options());
    const request = { ...defaults, noOverwrite: true, maxBytes: 4 };
    vi.mocked(signPut).mockImplementationOnce(failure as typeof signPut);
    const error = await blob.signedUploadUrl(key, request).catch((reason: unknown) => reason);
    expectRedactedError(error, "blob_signed_upload_signing_failed", [secretSentinel, urlSentinel]);
    expect(signPut).toHaveBeenCalledTimes(1);
    expectUnused(client);
    expect(verifies(await blob.signedUploadUrl(key, request), modes[0])).toBe(true);
    expect(signPut).toHaveBeenCalledTimes(2);
    expectUnused(client);
  });
});

function expectRedactedError(error: unknown, message: string, sentinels: string[]) {
  expect(error).toBeInstanceOf(Error);
  expect(error).toHaveProperty("message", message);
  expect(error).not.toHaveProperty("cause");
  const exposed = JSON.stringify(Object.getOwnPropertyDescriptors(error));
  for (const sentinel of sentinels) expect(exposed).not.toContain(sentinel);
}

runBlobPortContract("GCS XML", () => createGcsBlobStorage(xmlClient().client, options()));

describe("GCS-4 composes the existing blob port", () => {
  it("mints its own grant without accessing the client's legacy PUT presigner", async () => {
    const { client } = xmlClient();
    const transport = {
      ...client,
      async headObject(input: Parameters<S3ObjectClient["headObject"]>[0]) {
        expect(this).toBe(transport);
        return client.headObject(input);
      },
      get presignPutObject(): never {
        throw new Error("legacy PUT presigner accessed");
      },
    };
    const blob = createGcsBlobStorage(transport, options());
    expect(verifies(await blob.signedUploadUrl(key, defaults), modes[0])).toBe(true);
    expectUnused(client);
    await expect(blob.exists(key)).resolves.toBe(false);
    expect(client.headObject).toHaveBeenCalledWith({ Bucket: bucket, Key: key });
  });

  it("delegates read capabilities only when supplied", async () => {
    const { client } = xmlClient();
    const { getObject, presignGetObject, ...writes } = client;
    const writeOnly = createGcsBlobStorage(writes, options());
    expect(writeOnly.read).toBeUndefined();
    expect(writeOnly.signedReadUrl).toBeUndefined();
    const blob = createGcsBlobStorage(client, options());
    expect(blob.read).toBeTypeOf("function");
    await expect(blob.read?.(key)).resolves.toBeNull();
    await expect(blob.signedReadUrl?.(key, { expiresInSeconds: 1 })).resolves.toBe(`${origin}/fixture-read`);
    expect(getObject).toHaveBeenCalledWith({ Bucket: bucket, Key: key });
    expect(presignGetObject).toHaveBeenCalledWith({ Bucket: bucket, Key: key }, { expiresInSeconds: 1 });
  });

  it("uses one canonical object path and deletes only the intended raw key", async () => {
    const { client, objects } = xmlClient();
    const rootBytes = new Uint8Array([9]);
    const nestedBytes = new Uint8Array([1, 2]);
    objects.set("object.bin", rootBytes);
    const blob = createGcsBlobStorage(client, { ...options(), defaultContentType: "application/binary" });
    const escapedKey = "reports/%2E%2E/object.bin";
    const uploaded = await blob.upload(escapedKey, nestedBytes);
    expect(client.putObject).toHaveBeenCalledWith({ Bucket: bucket, Key: escapedKey, Body: nestedBytes, ContentType: "application/binary" });
    expect(uploaded).toEqual({ url: blob.urlFor(escapedKey), pathname: escapedKey });
    const grant = await blob.signedUploadUrl(escapedKey, { ...defaults, noOverwrite: true });
    for (const url of [uploaded.url, grant.url]) {
      expect(new URL(url).pathname).toBe("/fixture-bucket/reports/%252E%252E/object.bin");
    }
    for (const target of [uploaded.url, escapedKey]) {
      objects.set(escapedKey, nestedBytes);
      await blob.delete(target);
      expect(client.deleteObject).toHaveBeenLastCalledWith({ Bucket: bucket, Key: escapedKey });
      expect(objects.has(escapedKey)).toBe(false);
      expect(objects.get("object.bin")).toEqual(rootBytes);
    }
    client.putObject.mockClear();
    await expect(blob.upload("reports/\ud800.bin", nestedBytes)).rejects.toThrow("blob_key_invalid");
    expect(client.putObject).not.toHaveBeenCalled();
  });

  it("refuses invalid object URLs and redacts signed query values", async () => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, options());
    const signature = "fixture-signature-sentinel";
    for (const invalid of [
      `${origin}/${bucket}/reports/%XX`,
      `${origin}/${bucket}/reports/%2E%2E/object.bin`,
      `${origin}/${bucket}/reports%2Fobject.bin`,
      `${origin}/${bucket}/%6Fbject.bin`,
      `${origin}/${bucket}/object.bin?X-Goog-Signature=${signature}`,
      `${origin}/${bucket}/object.bin#fragment`,
      `${origin}/other-bucket/object.bin`,
    ]) {
      const error = await blob.delete(invalid).catch((reason: unknown) => reason);
      expectRedactedError(error, "blob_key_invalid", [signature]);
    }
    expectUnused(client);
  });

  it.each(["https:notes.txt", "HTTP:notes.txt", " https:notes.txt"])("refuses URL-like key %j for every operation so upload and delete agree", async (input) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, options());
    for (const operation of [
      () => blob.upload(input, new Uint8Array([1])),
      () => blob.delete(input),
      () => blob.exists(input),
      () => blob.read!(input),
      () => blob.signedReadUrl!(input, { expiresInSeconds: 1 }),
      () => blob.signedUploadUrl(input, defaults),
      async () => blob.urlFor(input),
    ]) {
      const error = await Promise.resolve().then(operation).catch((reason: unknown) => reason);
      expectRedactedError(error, "blob_key_invalid", [input]);
    }
    expectUnused(client);
  });

  it.each([
    "https:/storage.googleapis.com/other-bucket/a",
    `HTTPS:/storage.googleapis.com/${bucket}/a`,
    ` http:storage.googleapis.com/${bucket}/a`,
    "https:invalid%host/object.bin",
  ])("rejects a noncanonical HTTP(S) URL before deleting %s", async (input) => {
    const { client } = xmlClient();
    const blob = createGcsBlobStorage(client, options());
    const error = await blob.delete(input).catch((reason: unknown) => reason);
    expectRedactedError(error, "blob_key_invalid", [input]);
    expectUnused(client);
  });

  it("mints the same create-only grant for an existing key and leaves default binding dormant", async () => {
    const { client, objects } = xmlClient();
    const blob = createGcsBlobStorage(client, options());
    const request = { ...defaults, noOverwrite: true };
    const absent = await blob.signedUploadUrl(key, request);
    objects.set(key, new Uint8Array([1]));
    expect(await blob.signedUploadUrl(key, request)).toEqual(absent);
    expectUnused(client);

    const env = { PLATFORM_BUNDLE: "node-postgres", PLATFORM_BLOB: "s3", BLOB_S3_BUCKET: bucket };
    const binder = vi.fn((kind: string) => kind === "s3" ? blob : null);
    expect(createBundleComposer({ blob: binder })(env).ports.blob).toBe(blob);
    expect(binder).toHaveBeenCalledWith("s3", env);
    const factory = vi.fn(() => client);
    expect(bindBlobPort("gcs", env, { s3ClientFactory: factory })).toBeNull();
    expect(factory).not.toHaveBeenCalled();

    client.presignPutObject.mockResolvedValue("https://fixture.invalid/legacy?X-Amz-SignedHeaders=host;content-type;content-length;if-none-match");
    const s3 = bindBlobPort("s3", {
      ...env, BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS: "no_overwrite,content_length",
    }, { s3ClientFactory: factory });
    await expect(s3?.signedUploadUrl?.("object.bin", { ...request, contentLengthBytes: 0 })).resolves.toMatchObject({
      headers: { "Content-Type": defaults.contentType, "If-None-Match": "*", "Content-Length": "0" },
    });
    expect(client.presignPutObject).toHaveBeenCalledWith(
      { Bucket: bucket, Key: "object.bin", ContentType: defaults.contentType, IfNoneMatch: "*", ContentLength: 0 },
      { expiresInSeconds: 300 },
    );
  });
});
