import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystemBlobStorage } from "../../src/blob/filesystem.js";
import { runBlobPortContract } from "./blobPortContract.testFixtures.js";

describe("filesystem blob storage", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "blob-fs-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // The credential-free adapter: runs the full shared port contract for real in CI.
  runBlobPortContract("filesystem", () =>
    createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com" }),
  );

  it("preserves filesystem failures other than ENOENT", async () => {
    const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com" });
    writeFileSync(join(root, "file"), "contents");
    await expect(blob.exists("file/child")).rejects.toMatchObject({
      message: "blob_exists_unavailable", cause: { code: "ENOTDIR" },
    });
  });

  it("urlFor joins base url and normalized key", () => {
    const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com/" });
    expect(blob.urlFor("/objects/abc.png")).toBe("https://files.example.com/objects/abc.png");
  });

  it("rejects keys that escape the root", async () => {
    const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com" });
    await expect(blob.upload("../escape.png", Buffer.from("x"))).rejects.toThrow(
      /key_escapes_root/,
    );
    await expect(blob.read!("../escape.png")).rejects.toThrow(/key_escapes_root/);
    expect("signedReadUrl" in blob).toBe(false);
    expect("signedUploadUrl" in blob).toBe(false);
  });

  it("refuses read() through an in-root symlink to an out-of-root file while returning null for absent objects", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "blob-fs-outside-"));
    try {
      const outsideFile = join(outsideDir, "inert.txt");
      writeFileSync(outsideFile, "outside-inert-bytes");
      symlinkSync(outsideFile, join(root, "escape-link.txt"));
      symlinkSync(outsideDir, join(root, "escape-dir"));

      const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com" });
      await expect(blob.read!("escape-link.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-link.txt",
      );
      await expect(blob.read!("escape-dir/inert.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/inert.txt",
      );
      expect(await blob.read!("does-not-exist.txt")).toBeNull();
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("delete tolerates a missing object and accepts full urls", async () => {
    const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com" });
    await blob.upload("objects/keep.png", Buffer.from("data"));
    await blob.delete("https://files.example.com/objects/keep.png");
    expect(await blob.exists("objects/keep.png")).toBe(false);
    await expect(blob.delete("objects/already-gone.png")).resolves.toBeUndefined();
  });

  it("rejects unsafe blob keys across upload, exists, read, and delete while allowing nested keys", async () => {
    const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com" });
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
      await expect(blob.upload(badKey, Buffer.from("x"))).rejects.toThrow(
        /blob_key_invalid|filesystem_blob_key_escapes_root/,
      );
      await expect(blob.exists(badKey)).rejects.toThrow(
        /blob_key_invalid|filesystem_blob_key_escapes_root/,
      );
      await expect(blob.read!(badKey)).rejects.toThrow(
        /blob_key_invalid|filesystem_blob_key_escapes_root/,
      );
      await expect(blob.delete(badKey)).rejects.toThrow(
        /blob_key_invalid|filesystem_blob_key_escapes_root/,
      );
    }

    const nestedKey = "orders/2026/label-1.pdf";
    await blob.upload(nestedKey, Buffer.from("%PDF"));
    expect(await blob.exists(nestedKey)).toBe(true);
    expect(Buffer.from((await blob.read!(nestedKey)) ?? []).toString("utf8")).toBe("%PDF");
    await blob.delete(nestedKey);
    expect(await blob.exists(nestedKey)).toBe(false);
  });

  it("refuses symlinks outside root across upload, exists, delete, and list while validating prefixes", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "blob-fs-outside-"));
    try {
      const outsideFile = join(outsideDir, "inert.txt");
      writeFileSync(outsideFile, "outside-inert-bytes");
      symlinkSync(outsideFile, join(root, "escape-link.txt"));
      symlinkSync(outsideDir, join(root, "escape-dir"));
      symlinkSync(join(outsideDir, "missing.txt"), join(root, "dangling-link.txt"));
      symlinkSync(join(outsideDir, "missing-dir"), join(root, "dangling-dir"));

      const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example" });

      await expect(blob.upload("escape-dir/new.txt", Buffer.from("x"))).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/new.txt",
      );
      await expect(blob.upload("escape-dir/nested/new.txt", Buffer.from("x"))).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/nested/new.txt",
      );
      await expect(blob.upload("dangling-dir/new.txt", Buffer.from("x"))).rejects.toThrow(
        "filesystem_blob_key_escapes_root:dangling-dir/new.txt",
      );
      await expect(blob.upload("escape-link.txt", Buffer.from("overwrite"))).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-link.txt",
      );
      await expect(blob.upload("dangling-link.txt", Buffer.from("overwrite"))).rejects.toThrow(
        "filesystem_blob_key_escapes_root:dangling-link.txt",
      );
      expect(existsSync(join(outsideDir, "new.txt"))).toBe(false);
      expect(existsSync(join(outsideDir, "nested"))).toBe(false);
      expect(existsSync(join(outsideDir, "missing.txt"))).toBe(false);
      expect(readFileSync(outsideFile, "utf8")).toBe("outside-inert-bytes");

      await expect(blob.exists("escape-link.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-link.txt",
      );
      await expect(blob.exists("escape-dir/inert.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/inert.txt",
      );
      await expect(blob.exists("escape-dir/missing.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/missing.txt",
      );

      await expect(blob.delete("escape-link.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-link.txt",
      );
      await expect(blob.delete("escape-dir/inert.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/inert.txt",
      );
      await expect(blob.delete("dangling-link.txt")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:dangling-link.txt",
      );
      expect(existsSync(outsideFile)).toBe(true);

      await expect(blob.list("escape-dir")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir",
      );
      await expect(blob.list("escape-dir/")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/",
      );
      await expect(blob.list("escape-dir/sub/")).rejects.toThrow(
        "filesystem_blob_key_escapes_root:escape-dir/sub/",
      );
      await expect(blob.list("../outside")).rejects.toThrow(/blob_key_invalid/);
      await expect(blob.list("/objects/")).rejects.toThrow(/blob_key_invalid/);
      await expect(blob.list("objects//")).rejects.toThrow(/blob_key_invalid/);

      await blob.upload("objects/valid.txt", Buffer.from("ok"));
      expect(await blob.list("objects/")).toEqual({ keys: ["objects/valid.txt"] });
      expect(await blob.list()).toEqual({ keys: ["objects/valid.txt"] });
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
