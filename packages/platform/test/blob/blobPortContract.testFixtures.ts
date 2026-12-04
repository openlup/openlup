// Shared BlobStoragePort contract (Platform Portability, W5).
//
// The SAME assertion set (upload/exists/delete/list/urlFor, plus conditional contract blocks
// for optional read/signedReadUrl/signedUploadUrl when declared) runs against every adapter
// that supports real round-trips. The filesystem adapter runs it for real in CI; the S3 and
// Supabase adapters run it against in-memory fakes of their minimal structural client shapes.

import { describe, expect, it } from "vitest";
import type { BlobStoragePort } from "@openlup/core/platform-runtime";

const INVALID_EXPIRIES = [0, -1, 604_801, 1.5, Number.NaN, Number.POSITIVE_INFINITY] as const;

export function runBlobPortContract(name: string, make: () => BlobStoragePort): void {
  describe(`BlobStoragePort contract (${name})`, () => {
    it("uploads, detects existence, lists by prefix, and deletes", async () => {
      const blob = make();
      const key = "objects/hello.png";
      expect(await blob.exists(key)).toBe(false);

      const uploaded = await blob.upload(key, Buffer.from("png-bytes"), {
        contentType: "image/png",
      });
      expect(uploaded.pathname).toContain("hello.png");
      expect(uploaded.url).toBe(blob.urlFor(key));
      expect(await blob.exists(key)).toBe(true);

      const listed = await blob.list("objects/");
      expect(listed.keys).toContain(key);

      await blob.delete(key);
      expect(await blob.exists(key)).toBe(false);
    });

    it("lists only keys matching the requested prefix", async () => {
      const blob = make();
      await blob.upload("objects/one.png", Buffer.from("1"));
      await blob.upload("objects/two.png", Buffer.from("2"));
      await blob.upload("other/three.png", Buffer.from("3"));

      const objects = await blob.list("objects/");
      expect(objects.keys).toEqual(["objects/one.png", "objects/two.png"]);
    });

    it("lists 1,001 keys and finds a key beyond the first page", async () => {
      const blob = make();
      const keys = Array.from({ length: 1_001 }, (_, i) => `objects/${String(i).padStart(4, "0")}.bin`);
      const bytes = new Uint8Array([1]);
      for (let i = 0; i < keys.length; i += 32) {
        await Promise.all(keys.slice(i, i + 32).map((key) => blob.upload(key, bytes)));
      }
      expect(await blob.list("objects/")).toEqual({ keys });
      expect(await blob.exists(keys[1_000]!)).toBe(true);
      expect(await blob.exists("objects/absent.bin")).toBe(false);
    });

    it("urlFor is deterministic for a key", () => {
      const blob = make();
      expect(blob.urlFor("objects/x.png")).toBe(blob.urlFor("objects/x.png"));
      expect(blob.urlFor("objects/x.png")).toContain("objects/x.png");
    });

    describe("optional read contract", () => {
      it("reads uploaded bytes and returns null when absent or deleted (when declared)", async () => {
        const blob = make();
        if (!blob.read) return;

        const key = "objects/private-read.bin";
        expect(await blob.read(key)).toBeNull();

        const payload = new Uint8Array([0, 1, 2, 255, 10, 20]);
        await blob.upload(key, payload, { contentType: "application/octet-stream" });

        const bytes = await blob.read(key);
        expect(bytes).toBeInstanceOf(Uint8Array);
        expect(Array.from(bytes ?? [])).toEqual(Array.from(payload));

        await blob.delete(key);
        expect(await blob.read(key)).toBeNull();
      });
    });

    describe("optional signedReadUrl contract", () => {
      it("mints a signed read URL for valid expiries and refuses invalid expiries (when declared)", async () => {
        const blob = make();
        if (!blob.signedReadUrl) return;

        const minUrl = await blob.signedReadUrl("objects/doc.pdf", { expiresInSeconds: 1 });
        const maxUrl = await blob.signedReadUrl("objects/doc.pdf", { expiresInSeconds: 604_800 });
        expect(typeof minUrl).toBe("string");
        expect(minUrl.length).toBeGreaterThan(0);
        expect(typeof maxUrl).toBe("string");
        expect(maxUrl.length).toBeGreaterThan(0);

        for (const expiresInSeconds of INVALID_EXPIRIES) {
          await expect(
            blob.signedReadUrl("objects/doc.pdf", { expiresInSeconds }),
          ).rejects.toThrow("blob_signed_url_expiry_invalid");
        }
      });
    });

    describe("optional signedUploadUrl contract", () => {
      it("mints a PUT upload URL carrying Content-Type and refuses invalid expiries (when declared)", async () => {
        const blob = make();
        if (!blob.signedUploadUrl) return;

        const minGrant = await blob.signedUploadUrl("objects/upload.pdf", {
          expiresInSeconds: 1,
          contentType: "application/pdf",
        });
        expect(minGrant.method).toBe("PUT");
        expect(minGrant.url.length).toBeGreaterThan(0);
        expect(minGrant.headers["Content-Type"]).toBe("application/pdf");

        const maxGrant = await blob.signedUploadUrl("objects/upload.pdf", {
          expiresInSeconds: 604_800,
          contentType: "image/webp",
        });
        expect(maxGrant.method).toBe("PUT");
        expect(maxGrant.headers["Content-Type"]).toBe("image/webp");

        for (const expiresInSeconds of INVALID_EXPIRIES) {
          await expect(
            blob.signedUploadUrl("objects/upload.pdf", {
              expiresInSeconds,
              contentType: "application/pdf",
            }),
          ).rejects.toThrow("blob_signed_url_expiry_invalid");
        }
      });
    });
  });
}
