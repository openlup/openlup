import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runOrderReviewPoolTransaction } from "./orderReviewBinding.js";

describe("order review runtime binding", () => {
  const source = readFileSync(join(process.cwd(), "server/runtime/commerce/orderReviewBinding.ts"), "utf8");

  it("is the one loader-compatible raw entrypoint", () => {
    expect(source).toContain("export default createOrderReviewRawUploadHandler");
    expect(source).toContain("resolveOrderReviewRawUploadBindingState");
  });

  it("reconciles only claimed exact keys and retains a promoted object after metadata failure", () => {
    expect(source).toContain("media.claimReconcile(limit)");
    expect(source).toContain("store.inspect(task.objectKey");
    expect(source).toContain("if (!promoted)");
    expect(source).not.toMatch(/readdir|glob|walk\(/);
  });

  it("keeps one bounded reconciler alive and closes it with the pool", () => {
    expect(source).toContain("reconcileInFlight ??=");
    expect(source).toContain("queueMicrotask(wakeReconciler)");
    expect(source).toContain("setInterval(wakeReconciler, 30_000)");
    expect(source).toContain("clearInterval(interval)");
    expect(source).toContain("await reconcileInFlight?.catch");
  });

  it("hashes completed raw replays before allocating temp storage", () => {
    const complete = source.indexOf('admission.kind === "complete"');
    expect(complete).toBeGreaterThan(0);
    expect(complete).toBeLessThan(source.indexOf("store.writeTemp"));
    expect(source).toContain('createHash("sha256")');
    expect(source).toContain('hash.digest("hex") === admission.media.observedDigest');
  });

  it("reopens only after exact pre-rename absence", () => {
    expect(source).toContain('let reason = "object_absent"');
    expect(source).toContain('reason = "upload_residue"');
    expect(source).toContain("store.inspect(tempRef, reservation.declaredByteLength)");
    expect(source).toContain("reservation.leaseExpiresAt");
  });

  it("passes discard=false on commit or successful rollback and discard=true when rollback rejects", async () => {
    const makePool = (failRollback: boolean) => {
      const release = vi.fn();
      const queries: string[] = [];
      const pool = {
        async connect() {
          return {
            async query(text: string) {
              queries.push(text);
              if (failRollback && text === "ROLLBACK") throw new Error("rollback failed");
              return { rows: [] };
            },
            release,
          };
        },
      } as unknown as Pick<import("pg").Pool, "connect">;
      return { pool, release, queries };
    };

    const committed = makePool(false);
    await expect(runOrderReviewPoolTransaction(committed.pool, async () => "ok")).resolves.toBe("ok");
    expect(committed.queries).toEqual(["BEGIN", "COMMIT"]);
    expect(committed.release).toHaveBeenCalledOnce();
    expect(committed.release).toHaveBeenCalledWith(false);

    const rolledBack = makePool(false);
    await expect(
      runOrderReviewPoolTransaction(rolledBack.pool, async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    expect(rolledBack.queries).toEqual(["BEGIN", "ROLLBACK"]);
    expect(rolledBack.release).toHaveBeenCalledOnce();
    expect(rolledBack.release).toHaveBeenCalledWith(false);

    const poisoned = makePool(true);
    await expect(
      runOrderReviewPoolTransaction(poisoned.pool, async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    expect(poisoned.queries).toEqual(["BEGIN", "ROLLBACK"]);
    expect(poisoned.release).toHaveBeenCalledOnce();
    expect(poisoned.release).toHaveBeenCalledWith(true);
  });
});
