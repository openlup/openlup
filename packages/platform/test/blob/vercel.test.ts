import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory @vercel/blob mock so the adapter's mapping logic is exercised without network/creds.
const store = new Map<string, { url: string; pathname: string; uploadedAt: Date }>();
const putSpy = vi.fn();
const delSpy = vi.fn();
const headSpy = vi.fn();
const listSpy = vi.fn();
class BlobNotFoundError extends Error {}

vi.mock("@vercel/blob", () => ({
  put: (pathname: string, _body: unknown, opts: Record<string, unknown>) => {
    putSpy(pathname, opts);
    const url = `https://store123.public.blob.vercel-storage.com/${pathname}`;
    const entry = { url, pathname, uploadedAt: new Date("2026-06-01T00:00:00Z") };
    store.set(pathname, entry);
    return Promise.resolve({ url, pathname });
  },
  del: (url: string) => {
    delSpy(url);
    for (const [key, entry] of store) if (entry.url === url || key === url) store.delete(key);
    return Promise.resolve();
  },
  head: (url: string) => {
    headSpy(url);
    const found = [...store.values()].find((entry) => entry.url === url);
    if (!found) return Promise.reject(new BlobNotFoundError());
    return Promise.resolve({ url: found.url });
  },
  list: (opts: { prefix?: string; cursor?: string } = {}) => {
    listSpy(opts);
    const blobs = [...store.values()].filter(
      (entry) => !opts.prefix || entry.pathname.startsWith(opts.prefix),
    );
    const offset = Number(opts.cursor ?? 0);
    const next = offset + 1_000;
    return Promise.resolve({ blobs: blobs.slice(offset, next), hasMore: next < blobs.length, cursor: String(next) });
  },
}));

import * as vercelBlob from "@vercel/blob";
import {
  createVercelBlobStorage,
  parseVercelStoreId,
} from "../../src/blob/vercel.js";
import { runBlobPortContract } from "./blobPortContract.testFixtures.js";

const TOKEN = "vercel_blob_rw_Store123_secretpart";

describe("vercel blob storage", () => {
  beforeEach(() => {
    store.clear();
    putSpy.mockClear();
    delSpy.mockClear();
    headSpy.mockClear();
    listSpy.mockClear();
  });

  runBlobPortContract("vercel", () => createVercelBlobStorage({ sdk: vercelBlob, env: {}, token: TOKEN }));

  it("parseVercelStoreId lowercases the store id and rejects bad tokens", () => {
    expect(parseVercelStoreId(TOKEN)).toBe("store123");
    expect(() => parseVercelStoreId(undefined)).toThrow(/missing/);
    expect(() => parseVercelStoreId("garbage")).toThrow(/invalid/);
  });

  it("urlFor builds the deterministic public CDN url from the token store id", () => {
    const blob = createVercelBlobStorage({ sdk: vercelBlob, env: {}, token: TOKEN });
    expect(blob.urlFor("objects/abc.png")).toBe(
      "https://store123.public.blob.vercel-storage.com/objects/abc.png",
    );
  });

  it("upload preserves the byte-identical put options", async () => {
    const blob = createVercelBlobStorage({ sdk: vercelBlob, env: {}, token: TOKEN, defaultContentType: "image/png" });
    await blob.upload("objects/x.png", Buffer.from("png"));
    expect(putSpy).toHaveBeenCalledWith("objects/x.png", {
      access: "public",
      contentType: "image/png",
      addRandomSuffix: false,
      cacheControlMaxAge: 60 * 60 * 24 * 30,
    });
  });

  it("listDetailed surfaces uploadedAt for the TTL cron when hasMore is absent", async () => {
    const entry = { pathname: "objects/y.png", url: "https://example.test/y.png", uploadedAt: new Date(0) };
    const list = vi.fn().mockResolvedValueOnce({ blobs: [entry] });
    const blob = createVercelBlobStorage({ sdk: { ...vercelBlob, list }, env: {}, token: TOKEN });
    await expect(blob.listDetailed("objects/")).resolves.toEqual({ blobs: [entry] });
    expect(list).toHaveBeenCalledExactlyOnceWith({ prefix: "objects/" });
  });

  it.each([2, 3])("listDetailed preserves provider order across %i pages", async (pageCount) => {
    const prefix = "objects/";
    const entries = ["z.png", "a.png", "m.png"].slice(0, pageCount).map((name, index) => ({
      pathname: prefix + name,
      url: "https://example.test/" + name,
      uploadedAt: new Date(index),
    }));
    const list = vi.fn();
    for (const [index, entry] of entries.entries()) {
      list.mockResolvedValueOnce({
        blobs: [{ ...entry, size: 12 }],
        hasMore: index < pageCount - 1,
        cursor: `page-${index + 2}`,
      });
    }

    const blob = createVercelBlobStorage({ sdk: { ...vercelBlob, list }, env: {} });
    await expect(blob.listDetailed(prefix)).resolves.toEqual({ blobs: entries });
    expect(list.mock.calls).toEqual([
      [{ prefix }],
      ...entries.slice(1).map((_, index) => [{ prefix, cursor: `page-${index + 2}` }]),
    ]);
  });

  it.each([{ status: 403 }, new Error("timeout"), { status: 429 }, new Error("not found")])(
    "exists preserves provider failures (%j)", async (error) => {
      const sdk = { ...vercelBlob, head: () => Promise.reject(error) };
      const blob = createVercelBlobStorage({ sdk, env: {}, token: TOKEN });
      await expect(blob.exists("objects/missing.png")).rejects.toMatchObject({
        message: "blob_exists_unavailable", cause: error,
      });
    },
  );

  describe.each(["list", "listDetailed"] as const)("%s pagination refusals", (method) => {
    it.each([
      { hasMore: true },
      { hasMore: true, cursor: "" },
      { hasMore: true, cursor: 17 },
      { hasMore: "true", cursor: "next" },
    ])("refuses malformed continuation %j", async (continuation) => {
      const list = vi.fn().mockResolvedValueOnce({ blobs: [], ...continuation });
      const blob = createVercelBlobStorage({ sdk: { ...vercelBlob, list }, env: {} });
      await expect(blob[method]()).rejects.toThrow("blob_list_pagination_invalid");
      expect(list).toHaveBeenCalledExactlyOnceWith({});
    });

    it.each([{ hasMore: 0 }, { hasMore: undefined }, { hasMore: null }])(
      "treats a falsy hasMore as the last page %j", async (continuation) => {
        const list = vi.fn().mockResolvedValueOnce({ blobs: [], cursor: "next", ...continuation });
        const blob = createVercelBlobStorage({ sdk: { ...vercelBlob, list }, env: {} });
        await expect(blob[method]()).resolves.toBeDefined();
        expect(list).toHaveBeenCalledExactlyOnceWith({});
      },
    );

    it("refuses a cursor already seen on an earlier page", async () => {
      const list = vi.fn()
        .mockResolvedValueOnce({ blobs: [], hasMore: true, cursor: "first" })
        .mockResolvedValueOnce({ blobs: [], hasMore: true, cursor: "second" })
        .mockResolvedValueOnce({ blobs: [], hasMore: true, cursor: "first" });
      const blob = createVercelBlobStorage({ sdk: { ...vercelBlob, list }, env: {} });
      await expect(blob[method]()).rejects.toThrow("blob_list_pagination_invalid");
      expect(list.mock.calls).toEqual([[{}], [{ cursor: "first" }], [{ cursor: "second" }]]);
    });
  });

  it("rejects unsafe blob keys across upload, exists, delete, and urlFor while allowing nested keys", async () => {
    const blob = createVercelBlobStorage({ sdk: vercelBlob, env: {}, token: TOKEN });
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
    expect(putSpy).not.toHaveBeenCalled();
    expect(headSpy).not.toHaveBeenCalled();
    expect(delSpy).not.toHaveBeenCalled();

    const nestedKey = "orders/2026/label-1.pdf";
    await blob.upload(nestedKey, Buffer.from("%PDF"), { contentType: "application/pdf" });
    expect(await blob.exists(nestedKey)).toBe(true);
    await blob.delete(nestedKey);
    expect(await blob.exists(nestedKey)).toBe(false);
  });

  it("rejects foreign origins and unsafe paths when deleting by URL while allowing configured store URLs", async () => {
    const blob = createVercelBlobStorage({ sdk: vercelBlob, env: {}, token: TOKEN });
    const nestedKey = "orders/2026/label-1.pdf";
    const validUrl = blob.urlFor(nestedKey);

    for (const badUrl of [
      "https://evil.example/orders/2026/label-1.pdf",
      "https://otherstore.public.blob.vercel-storage.com/orders/2026/label-1.pdf",
      "http://store123.public.blob.vercel-storage.com/orders/2026/label-1.pdf",
      "https://store123.public.blob.vercel-storage.com/a/../b",
      "https://store123.public.blob.vercel-storage.com/orders/label.pdf?x=1",
      "https://store123.public.blob.vercel-storage.com/orders/label.pdf#frag",
    ]) {
      await expect(blob.delete(badUrl)).rejects.toThrow(/blob_(url|key)_/);
    }
    expect(delSpy).not.toHaveBeenCalled();

    await blob.upload(nestedKey, Buffer.from("%PDF"));
    await blob.delete(validUrl);
    expect(delSpy).toHaveBeenCalledExactlyOnceWith(validUrl);
    expect(await blob.exists(nestedKey)).toBe(false);
  });

  it("rejects non-default ports and spoofed suffixes in token-less URL delete fallback", async () => {
    const tokenlessBlob = createVercelBlobStorage({ sdk: vercelBlob, env: {} });
    for (const badUrl of [
      "https://store123.public.blob.vercel-storage.com:8443/orders/2026/label-1.pdf",
      "https://evil.public.blob.vercel-storage.com.attacker.example/orders/2026/label-1.pdf",
      "http://store123.public.blob.vercel-storage.com/orders/2026/label-1.pdf",
    ]) {
      await expect(tokenlessBlob.delete(badUrl)).rejects.toThrow(/blob_url_/);
    }
    expect(delSpy).not.toHaveBeenCalled();

    const okUrl = "https://store123.public.blob.vercel-storage.com/orders/2026/label-1.pdf";
    await tokenlessBlob.delete(okUrl);
    expect(delSpy).toHaveBeenCalledExactlyOnceWith(okUrl);
  });

  it("rejects unsafe prefixes on list and listDetailed", async () => {
    const blob = createVercelBlobStorage({ sdk: vercelBlob, env: {}, token: TOKEN });
    for (const badPrefix of ["../secret", "/abs", "a?b=1", "a#frag", "a\r\nb", "/"]) {
      await expect(blob.list(badPrefix)).rejects.toThrow("blob_prefix_invalid");
      await expect(blob.listDetailed(badPrefix)).rejects.toThrow("blob_prefix_invalid");
    }
  });
});
