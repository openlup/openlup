import { describe, expect, it } from "vitest";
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

  it("declares none of read, signedReadUrl or signedUploadUrl when the bucket omits optional members", () => {
    const blob = createSupabaseBlobStorage(makeMinimalClient(), "media");
    expect("read" in blob).toBe(false);
    expect("signedReadUrl" in blob).toBe(false);
    expect("signedUploadUrl" in blob).toBe(false);
  });

  it("declares read and signedReadUrl independently based on bucket capabilities and surfaces provider errors", async () => {
    const readOnlyClient: SupabaseStorageClient = {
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
        }),
      },
    };
    const readOnlyBlob = createSupabaseBlobStorage(readOnlyClient, "media");
    expect(typeof readOnlyBlob.read).toBe("function");
    expect("signedReadUrl" in readOnlyBlob).toBe(false);
    expect(Array.from((await readOnlyBlob.read!("ok")) ?? [])).toEqual([4, 5]);
    await expect(readOnlyBlob.read!("err")).rejects.toThrow("supabase_storage_read_failed:forbidden");

    const signedOnlyClient: SupabaseStorageClient = {
      storage: {
        from: () => ({
          upload: () => Promise.resolve({ data: {}, error: null }),
          remove: () => Promise.resolve({ data: {}, error: null }),
          list: () => Promise.resolve({ data: [], error: null }),
          getPublicUrl: (p: string) => ({ data: { publicUrl: p } }),
          createSignedUrl: () => Promise.resolve({ data: null, error: { message: "denied" } }),
        }),
      },
    };
    const signedOnlyBlob = createSupabaseBlobStorage(signedOnlyClient, "media");
    expect("read" in signedOnlyBlob).toBe(false);
    expect(typeof signedOnlyBlob.signedReadUrl).toBe("function");
    await expect(signedOnlyBlob.signedReadUrl!("doc.pdf", { expiresInSeconds: 900 }))
      .rejects.toThrow("supabase_storage_signed_read_url_failed:denied");
  });
});
