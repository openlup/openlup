import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseStorageBucket, SupabaseStorageClient } from "@openlup/platform/blob";
import { createSupabaseBlobStorage } from "../../src/blob/supabase.js";
import { runBlobPortContract } from "./blobPortContract.testFixtures.js";

const PUBLIC_PREFIX = "https://proj.supabase.co/storage/v1/object/public";

// Minimal in-memory Supabase Storage fake matching the bucket API surface (including optional private ops).
function makeFakeClient(bucket: string): SupabaseStorageClient {
  const files = new Map<string, Uint8Array>();
  return {
    storage: {
      from(b: string) {
        expect(b).toBe(bucket);
        return {
          upload(path: string, bytes: Uint8Array, _opts) {
            files.set(path, new Uint8Array(bytes));
            return Promise.resolve({ data: { path }, error: null });
          },
          remove(paths: string[]) {
            for (const p of paths) files.delete(p);
            return Promise.resolve({ data: {}, error: null });
          },
          list(prefix, { limit = 100, offset = 0 } = {}) {
            const base = prefix ? `${prefix.replace(/\/$/, "")}/` : "";
            const names = [...files.keys()]
              .filter((key) => key.startsWith(base))
              .map((key) => key.slice(base.length))
              .filter((leaf) => !leaf.includes("/"));
            return Promise.resolve({
              data: names.slice(offset, offset + limit).map((name) => ({ name })), error: null,
            });
          },
          getPublicUrl(path: string) {
            return { data: { publicUrl: `${PUBLIC_PREFIX}/${bucket}/${path}` } };
          },
          download(path: string) {
            const bytes = files.get(path);
            if (!bytes) {
              return Promise.resolve({
                data: null,
                error: { message: "Object not found", statusCode: "404" },
              });
            }
            return Promise.resolve({
              data: new Blob([new Uint8Array(bytes)]),
              error: null,
            });
          },
          createSignedUrl(path: string, expiresIn: number) {
            return Promise.resolve({
              data: { signedUrl: `https://proj.supabase.co/storage/v1/object/sign/${bucket}/${path}?expires=${expiresIn}` },
              error: null,
            });
          },
        };
      },
    },
  };
}

function makeMinimalClient(): SupabaseStorageClient {
  return {
    storage: {
      from() {
        return {
          upload: () => Promise.resolve({ data: {}, error: null }),
          remove: () => Promise.resolve({ data: {}, error: null }),
          list: () => Promise.resolve({ data: [], error: null }),
          getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
        };
      },
    },
  };
}

describe("supabase blob storage", () => {
  runBlobPortContract("supabase", () => createSupabaseBlobStorage(makeFakeClient("media"), "media"));

  it.each([{ status: 403, message: "Forbidden" }, { status: 429, message: "Throttled" }, new Error("timeout")])(
    "exists preserves provider failures (%j)", async (error) => {
      const bucket = makeMinimalClient().storage.from("media");
      bucket.list = () => error instanceof Error ? Promise.reject(error) : Promise.resolve({ data: null, error });
      const blob = createSupabaseBlobStorage({ storage: { from: () => bucket } }, "media");
      await expect(blob.exists("objects/absent.bin")).rejects.toMatchObject({
        message: "blob_exists_unavailable", cause: error,
      });
    },
  );

  it.each(["repeated non-first", "partially overlapping", "reordered first"])("refuses %s pages", async (kind) => {
    const bucket = makeMinimalClient().storage.from("media");
    const first = Array.from({ length: 100 }, (_, i) => ({ name: `${i}.bin` }));
    const second = Array.from({ length: 100 }, (_, i) => ({ name: `${i + 100}.bin` }));
    const list = vi.fn<SupabaseStorageBucket["list"]>(() => Promise.reject(new Error("unexpected page")));
    bucket.list = list;
    const blob = createSupabaseBlobStorage({ storage: { from: () => bucket } }, "media");
    const mockPages = () => {
      list.mockResolvedValueOnce({ data: first, error: null });
      if (kind === "repeated non-first") {
        list.mockResolvedValueOnce({ data: second, error: null });
        list.mockResolvedValueOnce({ data: second, error: null });
      } else {
        const data = kind === "partially overlapping" ? [first[0]!, second[0]!] : [...first].reverse();
        list.mockResolvedValueOnce({ data, error: null });
      }
    };
    mockPages();
    await expect(blob.list()).rejects.toMatchObject({ message: "blob_list_pagination_invalid" });
    mockPages();
    await expect(blob.exists("absent.bin")).rejects.toMatchObject({
      message: "blob_exists_unavailable", cause: { message: "blob_list_pagination_invalid" },
    });
  });

  it("keeps one-argument list clients and their structurally typed entries compatible", async () => {
    const bucket = makeMinimalClient().storage.from("media");
    const data = Array.from({ length: 100 }, (_, id) => ({ name: `${id}.bin`, id }));
    const list = vi.fn(async (_prefix?: string) => ({ data: data.map((entry) => ({ ...entry })), error: null }));
    const compatibleList: SupabaseStorageBucket["list"] = list;
    bucket.list = compatibleList;
    const blob = createSupabaseBlobStorage({ storage: { from: () => bucket } }, "media");
    await expect(blob.list("objects")).resolves.toEqual({ keys: data.map(({ name }) => `objects/${name}`).sort() });
    await expect(blob.exists("objects/absent.bin")).resolves.toBe(false);
    const calls = [["objects", { limit: 100, offset: 0 }], ["objects", { limit: 100, offset: 100 }]];
    expect(list.mock.calls).toEqual([...calls, ...calls]);
  });

  it("refuses a first page repeated after a disjoint page", async () => {
    const bucket = makeMinimalClient().storage.from("media");
    const first = Array.from({ length: 100 }, (_, i) => ({ name: `${i}.bin` }));
    const second = Array.from({ length: 100 }, (_, i) => ({ name: `${i + 100}.bin` }));
    const list = vi.fn<SupabaseStorageBucket["list"]>()
      .mockResolvedValueOnce({ data: first, error: null })
      .mockResolvedValueOnce({ data: second, error: null })
      .mockResolvedValueOnce({ data: first, error: null });
    bucket.list = list;
    const blob = createSupabaseBlobStorage({ storage: { from: () => bucket } }, "media");
    await expect(blob.list()).rejects.toMatchObject({ message: "blob_list_pagination_invalid" });
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("does not mistake a file page for a repeat of a same-named folder page", async () => {
    const bucket = makeMinimalClient().storage.from("media");
    const folders = Array.from({ length: 100 }, (_, i) => ({ name: `${i}`, id: null }));
    const files = Array.from({ length: 100 }, (_, i) => ({ name: `${i}`, id: `f${i}` }));
    // Folder recursion and any later page are empty.
    const list = vi.fn<SupabaseStorageBucket["list"]>(async () => ({ data: [], error: null }))
      .mockResolvedValueOnce({ data: folders, error: null })
      .mockResolvedValueOnce({ data: files, error: null })
      .mockResolvedValueOnce({ data: [], error: null });
    bucket.list = list;
    const blob = createSupabaseBlobStorage({ storage: { from: () => bucket } }, "media");
    const { keys } = await blob.list();
    expect(keys).toEqual(expect.arrayContaining(files.map(({ name }) => name)));
  });

  it("typechecks legacy list clients against the public declaration", () => {
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck",
      "--target", "ES2022", "--module", "NodeNext", "--types", "node", fileURLToPath(import.meta.url)]);
  });

  it("sorts keys after traversing folders and siblings", async () => {
    const bucket = makeMinimalClient().storage.from("media");
    bucket.list = async (prefix) => ({
      data: prefix === "objects/a" ? [{ name: "nested.txt", id: "file" }]
        : [{ name: "a", id: null }, { name: "a.txt", id: "sibling" }],
      error: null,
    });
    const blob = createSupabaseBlobStorage({ storage: { from: () => bucket } }, "media");
    expect(await blob.list("objects/")).toEqual({ keys: ["objects/a.txt", "objects/a/nested.txt"] });
    expect(await blob.exists("objects/a")).toBe(false);
  });

  it("upload uses upsert and returns the public url", async () => {
    const blob = createSupabaseBlobStorage(makeFakeClient("documents"), "documents", {
      defaultContentType: "application/pdf",
    });
    const result = await blob.upload("DOC123.pdf", Buffer.from("%PDF"));
    expect(result.url).toBe(`${PUBLIC_PREFIX}/documents/DOC123.pdf`);
    expect(result.pathname).toBe("DOC123.pdf");
  });

  it("upload throws a sanitized error when the bucket returns an error", async () => {
    const client: SupabaseStorageClient = {
      storage: {
        from() {
          return {
            upload: () => Promise.resolve({ data: null, error: { message: "boom" } }),
            remove: () => Promise.resolve({ data: null, error: null }),
            list: () => Promise.resolve({ data: [], error: null }),
            getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
          };
        },
      },
    };
    const blob = createSupabaseBlobStorage(client, "media");
    await expect(blob.upload("x.png", Buffer.from("x"))).rejects.toThrow(/upload_failed:boom/);
  });

  it("delete strips a full public url down to the bucket key", async () => {
    const client = makeFakeClient("media");
    const blob = createSupabaseBlobStorage(client, "media");
    await blob.upload("folder/file.png", Buffer.from("data"));
    await blob.delete(`${PUBLIC_PREFIX}/media/folder/file.png`);
    expect(await blob.exists("folder/file.png")).toBe(false);
  });

  it("keeps storage.from(bucket) lazy on a plain object compatible with Object.freeze and Object.keys", async () => {
    let initialized = false;
    const fake = makeFakeClient("media");
    const from = vi.fn((bucket: string) => {
      if (!initialized) throw new Error("client_not_initialized");
      return fake.storage.from(bucket);
    });
    const client: SupabaseStorageClient = { storage: { from } };

    const blob = createSupabaseBlobStorage(client, "media");
    expect(from).not.toHaveBeenCalled();

    // D1: Object.keys works without calling from() even while from() throws.
    const keys = Object.keys(blob);
    expect(keys).toEqual(
      expect.arrayContaining(["urlFor", "upload", "exists", "delete", "list", "read", "signedReadUrl"]),
    );
    expect(from).not.toHaveBeenCalled();

    // D1: Object.freeze(port) works without throwing and urlFor works afterward.
    Object.freeze(blob);
    expect(Object.isFrozen(blob)).toBe(true);
    expect(from).not.toHaveBeenCalled();

    initialized = true;
    expect(blob.urlFor("private/lazy.txt")).toBe(`${PUBLIC_PREFIX}/media/private/lazy.txt`);
    await blob.upload("private/lazy.txt", Buffer.from("lazy-bytes"), { contentType: "text/plain" });
    expect(Buffer.from((await blob.read!("private/lazy.txt")) ?? []).toString("utf8")).toBe("lazy-bytes");
    expect(await blob.signedReadUrl!("private/lazy.txt", { expiresInSeconds: 900 })).toContain(
      "/media/private/lazy.txt?expires=900",
    );
  });

  it("always exposes read and signedReadUrl and rejects at call time with *_unavailable when an injected bucket lacks them", async () => {
    const minimal = createSupabaseBlobStorage(makeMinimalClient(), "media");
    expect(typeof minimal.read).toBe("function");
    expect(typeof minimal.signedReadUrl).toBe("function");
    expect("read" in minimal).toBe(true);
    expect("signedReadUrl" in minimal).toBe(true);

    await expect(minimal.read!("dir/file.txt")).rejects.toThrow(
      "supabase_storage_read_failed:download_unavailable",
    );
    await expect(
      minimal.signedReadUrl!("dir/file.txt", { expiresInSeconds: 900 }),
    ).rejects.toThrow("supabase_storage_signed_read_url_failed:createSignedUrl_unavailable");
  });

  it("maps read misses only for HTTP 404 with NoSuchKey or message starting with Object not found and throws for everything else", async () => {
    const readWithError = (error: {
      message?: string;
      statusCode?: string | number;
      status?: number;
      code?: string;
      error?: string;
    }) => {
      const client: SupabaseStorageClient = {
        storage: {
          from: () => ({
            upload: () => Promise.resolve({ data: {}, error: null }),
            remove: () => Promise.resolve({ data: {}, error: null }),
            list: () => Promise.resolve({ data: [], error: null }),
            getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
            download: () => Promise.resolve({ data: null, error }),
          }),
        },
      };
      return createSupabaseBlobStorage(client, "media").read!("private/doc.pdf");
    };

    // Case 1: HTTP 404 + code NoSuchKey with bucket mentioned in message -> null
    expect(
      await readWithError({
        status: 404,
        code: "NoSuchKey",
        message: "The key does not exist in bucket media",
      }),
    ).toBeNull();
    expect(
      await readWithError({
        status: 404,
        code: "NoSuchKey",
        message: "Object not found in bucket media",
      }),
    ).toBeNull();
    expect(
      await readWithError({
        statusCode: "404",
        code: "NoSuchKey",
        message: "Object not found in bucket media",
      }),
    ).toBeNull();

    // Case 2: HTTP 404 without a conflicting provider code (or with generic "not_found" in code/error)
    // whose message starts with "Object not found" -> null
    expect(await readWithError({ status: 404, message: "Object not found" })).toBeNull();
    expect(await readWithError({ statusCode: "404", message: "Object not found" })).toBeNull();
    expect(
      await readWithError({ status: 400, statusCode: "404", message: "Object not found" }),
    ).toBeNull();
    expect(
      await readWithError({
        status: 400,
        statusCode: "404",
        error: "not_found",
        message: "Object not found",
      }),
    ).toBeNull();
    expect(
      await readWithError({
        status: 404,
        code: "not_found",
        message: "Object not found",
      }),
    ).toBeNull();
    expect(
      await readWithError({
        status: 400,
        statusCode: "404",
        code: "not_found",
        message: "Object not found",
      }),
    ).toBeNull();
    expect(
      await readWithError({ status: 404, message: "Object not found in bucket media" }),
    ).toBeNull();

    // Cases 3, 4, 5 and other non-miss errors -> throw supabase_storage_read_failed
    const throwCases: Array<{
      label: string;
      error: {
        message?: string;
        statusCode?: string | number;
        status?: number;
        code?: string;
        error?: string;
      };
    }> = [
      // R4A-1: explicit provider code other than NoSuchKey wins over "Object not found" message
      {
        label: "404 code NoSuchBucket with Object not found message",
        error: {
          status: 404,
          code: "NoSuchBucket",
          message: "Object not found because bucket media does not exist",
        },
      },
      {
        label: "400/404 code InvalidRequest with Object not found message",
        error: {
          status: 400,
          statusCode: "404",
          code: "InvalidRequest",
          message: "Object not found",
        },
      },
      {
        label: "404 error NoSuchBucket with Object not found message",
        error: {
          status: 404,
          error: "NoSuchBucket",
          message: "Object not found",
        },
      },
      // Case 3: legacy error "not_found" or code "not_found" with "Bucket not found" -> throw
      { label: "404 error not_found Bucket not found", error: { status: 404, error: "not_found", message: "Bucket not found" } },
      { label: "400/404 error not_found Bucket not found", error: { status: 400, statusCode: "404", error: "not_found", message: "Bucket not found" } },
      { label: "404 code not_found Bucket not found", error: { status: 404, code: "not_found", message: "Bucket not found" } },
      { label: "400/404 code not_found Bucket not found", error: { status: 400, statusCode: "404", code: "not_found", message: "Bucket not found" } },
      { label: "code not_found Bucket not found", error: { code: "not_found", message: "Bucket not found" } },
      // Case 4: 404 "Bucket media does not exist" -> throw
      { label: "404 Bucket media does not exist", error: { status: 404, message: "Bucket media does not exist" } },
      // Case 5: 403 (and 401) any message -> throw
      { label: "403 Object not found", error: { status: 403, message: "Object not found" } },
      { label: "403 NoSuchKey Object not found", error: { statusCode: "403", code: "NoSuchKey", message: "Object not found" } },
      { label: "403 bucket not found or access denied", error: { status: 403, message: "Bucket not found or access denied" } },
      { label: "403 authorization policy not found", error: { status: 403, message: "Authorization policy not found" } },
      { label: "401 NoSuchKey Object not found", error: { status: 401, code: "NoSuchKey", message: "Object not found" } },
      // Non-404 status or unrecognized 404 message without NoSuchKey -> throw
      { label: "500 NoSuchKey Object not found", error: { status: 500, code: "NoSuchKey", message: "Object not found" } },
      { label: "404 other resource message without NoSuchKey", error: { status: 404, message: "The resource was not found" } },
      { label: "no status Object not found", error: { message: "Object not found" } },
    ];
    for (const { error } of throwCases) {
      await expect(readWithError(error)).rejects.toThrow(
        `supabase_storage_read_failed:${error.message}`,
      );
    }
  });

  it("refuses unsafe or traversal keys in read and signedReadUrl before calling the provider while ordinary keys work", async () => {
    const download = vi.fn(() => Promise.resolve({ data: new Uint8Array([7, 8]), error: null }));
    const createSignedUrl = vi.fn((path: string, expiresIn: number) =>
      Promise.resolve({
        data: { signedUrl: `https://proj.supabase.co/storage/v1/object/sign/media/${path}?expires=${expiresIn}` },
        error: null,
      }),
    );
    const from = vi.fn(() => ({
      upload: () => Promise.resolve({ data: {}, error: null }),
      remove: () => Promise.resolve({ data: {}, error: null }),
      list: () => Promise.resolve({ data: [], error: null }),
      getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
      download,
      createSignedUrl,
    }));
    const blob = createSupabaseBlobStorage({ storage: { from } }, "media");

    for (const badKey of [
      "",
      "/abs/path",
      "/",
      "..",
      "a/../b",
      ".",
      "./a",
      "a/./b",
      "a//b",
      "dir/",
      "a\\..\\b",
      "dir\\file.txt",
      "%2e%2e/x",
      "a/%2E%2E/b",
      "dir/file.txt?download=1",
      "dir/file.txt#frag",
      "dir/\nfile.txt",
      "dir/\u0000file.txt",
      "dir/\u007ffile.txt",
      "dir/\u0085file.txt",
    ]) {
      await expect(blob.read!(badKey)).rejects.toThrow("supabase_storage_key_invalid");
      await expect(blob.signedReadUrl!(badKey, { expiresInSeconds: 900 })).rejects.toThrow(
        "supabase_storage_key_invalid",
      );
    }
    expect(from).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(createSignedUrl).not.toHaveBeenCalled();

    expect(Array.from((await blob.read!("dir/file.txt")) ?? [])).toEqual([7, 8]);
    expect(await blob.signedReadUrl!("dir/file.txt", { expiresInSeconds: 900 })).toBe(
      "https://proj.supabase.co/storage/v1/object/sign/media/dir/file.txt?expires=900",
    );
    expect(download).toHaveBeenCalledExactlyOnceWith("dir/file.txt");
    expect(createSignedUrl).toHaveBeenCalledExactlyOnceWith("dir/file.txt", 900);
  });

  it("surfaces provider errors on read and signedReadUrl", async () => {
    const readClient: SupabaseStorageClient = {
      storage: {
        from: () => ({
          upload: () => Promise.resolve({ data: {}, error: null }),
          remove: () => Promise.resolve({ data: {}, error: null }),
          list: () => Promise.resolve({ data: [], error: null }),
          getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
          download: (path: string) =>
            path === "err"
              ? Promise.resolve({ data: null, error: { message: "forbidden", statusCode: "403" } })
              : Promise.resolve({ data: new Uint8Array([4, 5]), error: null }),
          createSignedUrl: () => Promise.resolve({ data: null, error: { message: "denied" } }),
        }),
      },
    };
    const blob = createSupabaseBlobStorage(readClient, "media");
    expect(Array.from((await blob.read!("ok")) ?? [])).toEqual([4, 5]);
    await expect(blob.read!("err")).rejects.toThrow("supabase_storage_read_failed:forbidden");
    await expect(blob.signedReadUrl!("doc.pdf", { expiresInSeconds: 900 }))
      .rejects.toThrow("supabase_storage_signed_read_url_failed:denied");
  });

  it("rejects unsafe blob keys across upload, exists, delete, and urlFor while allowing nested keys", async () => {
    const client = makeFakeClient("media");
    const blob = createSupabaseBlobStorage(client, "media");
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
    }

    const nestedKey = "orders/2026/label-1.pdf";
    await blob.upload(nestedKey, Buffer.from("%PDF"), { contentType: "application/pdf" });
    expect(await blob.exists(nestedKey)).toBe(true);
    await blob.delete(nestedKey);
    expect(await blob.exists(nestedKey)).toBe(false);
  });

  it("rejects unsafe list prefixes", async () => {
    const blob = createSupabaseBlobStorage(makeFakeClient("media"), "media");
    for (const badPrefix of ["../secret", "/abs", "a?b=1", "a#frag", "a\r\nb", "/"]) {
      await expect(blob.list(badPrefix)).rejects.toThrow("blob_prefix_invalid");
    }
  });
});
