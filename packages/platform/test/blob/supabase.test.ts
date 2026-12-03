import { describe, expect, it, vi } from "vitest";
import {
  createSupabaseBlobStorage,
  type SupabaseStorageClient,
} from "../../src/blob/supabase.js";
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
          list(prefix?: string) {
            const base = prefix ? `${prefix.replace(/\/$/, "")}/` : "";
            const names = [...files.keys()]
              .filter((key) => key.startsWith(base))
              .map((key) => key.slice(base.length))
              .filter((leaf) => !leaf.includes("/"));
            return Promise.resolve({ data: names.map((name) => ({ name })), error: null });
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

  it("resolves the bucket lazily per operation so construction succeeds when from() throws until initialized", async () => {
    let initialized = false;
    const fake = makeFakeClient("media");
    const from = vi.fn((bucket: string) => {
      if (!initialized) throw new Error("client_not_initialized");
      return fake.storage.from(bucket);
    });
    const client: SupabaseStorageClient = { storage: { from } };

    const blob = createSupabaseBlobStorage(client, "media");
    expect(from).not.toHaveBeenCalled();
    expect("signedUploadUrl" in blob).toBe(false);

    initialized = true;
    await blob.upload("private/lazy.txt", Buffer.from("lazy-bytes"), { contentType: "text/plain" });
    expect(Buffer.from((await blob.read!("private/lazy.txt")) ?? []).toString("utf8")).toBe("lazy-bytes");
    expect(await blob.signedReadUrl!("private/lazy.txt", { expiresInSeconds: 900 })).toContain(
      "/media/private/lazy.txt?expires=900",
    );
  });

  it("refuses read and signedReadUrl when the lazily resolved bucket omits download or createSignedUrl", async () => {
    const blob = createSupabaseBlobStorage(makeMinimalClient(), "media");
    expect("signedUploadUrl" in blob).toBe(false);
    await expect(blob.read!("doc.pdf")).rejects.toThrow("supabase_storage_read_failed:download_unavailable");
    await expect(blob.signedReadUrl!("doc.pdf", { expiresInSeconds: 900 })).rejects.toThrow(
      "supabase_storage_signed_read_url_failed:createSignedUrl_unavailable",
    );
  });

  it("decides read errors by HTTP status first so 401 and 403 throw even when the message says not found", async () => {
    const cases: Array<{
      label: string;
      error: { message?: string; statusCode?: string | number; status?: number };
    }> = [
      { label: "403 bucket not found or access denied", error: { status: 403, message: "Bucket not found or access denied" } },
      { label: "403 authorization policy not found", error: { status: 403, message: "Authorization policy not found" } },
      { label: "403 string statusCode", error: { statusCode: "403", message: "Bucket not found or access denied" } },
      { label: "401 object not found", error: { status: 401, message: "Object not found" } },
      { label: "404 bucket not found", error: { status: 404, message: "Bucket not found" } },
    ];
    for (const { error } of cases) {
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
      const blob = createSupabaseBlobStorage(client, "media");
      await expect(blob.read!("private/doc.pdf")).rejects.toThrow(
        `supabase_storage_read_failed:${error.message}`,
      );
    }

    // Provider object-absent responses (404 or HTTP 400 carrying statusCode "404") still return null.
    for (const absentError of [
      { statusCode: "404", message: "Object not found" },
      { status: 400, statusCode: "404", message: "Object not found" },
      { status: 404, message: "The resource was not found" },
    ]) {
      const absentClient: SupabaseStorageClient = {
        storage: {
          from: () => ({
            upload: () => Promise.resolve({ data: {}, error: null }),
            remove: () => Promise.resolve({ data: {}, error: null }),
            list: () => Promise.resolve({ data: [], error: null }),
            getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
            download: () => Promise.resolve({ data: null, error: absentError }),
          }),
        },
      };
      const blob = createSupabaseBlobStorage(absentClient, "media");
      expect(await blob.read!("private/absent.pdf")).toBeNull();
    }
  });

  it("validates keys in read and signedReadUrl before calling the provider", async () => {
    const download = vi.fn();
    const createSignedUrl = vi.fn();
    const from = vi.fn(() => ({
      upload: () => Promise.resolve({ data: {}, error: null }),
      remove: () => Promise.resolve({ data: {}, error: null }),
      list: () => Promise.resolve({ data: [], error: null }),
      getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
      download,
      createSignedUrl,
    }));
    const blob = createSupabaseBlobStorage({ storage: { from } }, "media");

    for (const badKey of ["..", "a/../b", "", "/abs/path"]) {
      await expect(blob.read!(badKey)).rejects.toThrow("supabase_storage_key_invalid");
      await expect(blob.signedReadUrl!(badKey, { expiresInSeconds: 900 })).rejects.toThrow(
        "supabase_storage_key_invalid",
      );
    }
    expect(from).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(createSignedUrl).not.toHaveBeenCalled();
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
});
