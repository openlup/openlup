import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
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

  it("delete tolerates a missing object and accepts full urls", async () => {
    const blob = createFilesystemBlobStorage({ root, baseUrl: "https://files.example.com" });
    await blob.upload("objects/keep.png", Buffer.from("data"));
    await blob.delete("https://files.example.com/objects/keep.png");
    expect(await blob.exists("objects/keep.png")).toBe(false);
    await expect(blob.delete("objects/already-gone.png")).resolves.toBeUndefined();
  });
});
