import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { createAdminOrderReviewMediaBffHandler } from "./media.js";
import { createOrderReviewMediaBffHandler } from "../../order-review/media.js";

const MEDIA = "order-review-media:123e4567-e89b-12d3-a456-426614174000";
function response() { const out: { status?: number } = {}; const res = Object.assign(new EventEmitter(), { setHeader: vi.fn(), status: vi.fn((n: number) => { out.status = n; return res; }), json: vi.fn(() => res), write: vi.fn(() => true), end: vi.fn(), destroy: vi.fn() }); return { out, res: res as never, raw: res }; }

describe("admin order review media BFF", () => {
  it("requires a stable idempotency key before physical delete", async () => {
    const remove = vi.fn(); const target = response();
    await createAdminOrderReviewMediaBffHandler({
      env: { PLATFORM_BUNDLE: "node-postgres" }, authorize: async () => "admin-1",
      resolveBinding: async () => ({ deleteAdminMedia: remove } as never),
    })({ method: "DELETE", headers: {}, query: { mediaRef: MEDIA } } as never, target.res);
    expect(target.out.status).toBe(400); expect(remove).not.toHaveBeenCalled();

    const machine = response();
    await createAdminOrderReviewMediaBffHandler({
      env: { PLATFORM_BUNDLE: "node-postgres" },
      authorize: async () => ({ principalId: "machine-1", isMachineActor: true }),
      resolveBinding: async () => ({ deleteAdminMedia: remove } as never),
    })({ method: "DELETE", headers: { "idempotency-key": "delete:1" }, query: { mediaRef: MEDIA } } as never, machine.res);
    expect(machine.out.status).toBe(403);
    expect(remove).not.toHaveBeenCalled();
  });

  it("reports cleanup failures as unavailable rather than not found", async () => {
    const target = response();
    await createAdminOrderReviewMediaBffHandler({
      env: { PLATFORM_BUNDLE: "node-postgres" }, authorize: async () => "admin-1",
      resolveBinding: async () => ({ deleteAdminMedia: vi.fn().mockRejectedValue(new Error("disk")) } as never),
    })({ method: "DELETE", headers: { "idempotency-key": "delete:1" }, query: { mediaRef: MEDIA } } as never, target.res);
    expect(target.out.status).toBe(503);
  });

  it("reports a concurrent revoke/delete conflict as conflict", async () => {
    const target = response();
    await createAdminOrderReviewMediaBffHandler({
      env: { PLATFORM_BUNDLE: "node-postgres" }, authorize: async () => "admin-1",
      resolveBinding: async () => ({ deleteAdminMedia: vi.fn().mockRejectedValue(
        Object.assign(new Error("order_review_conflict"), { code: "23505" }),
      ) } as never),
    })({ method: "DELETE", headers: { "idempotency-key": "delete:race" }, query: { mediaRef: MEDIA } } as never, target.res);
    expect(target.out.status).toBe(409);
  });

  it("never opens pending metadata", async () => {
    const open = vi.fn(); const target = response();
    await createAdminOrderReviewMediaBffHandler({
      env: { PLATFORM_BUNDLE: "node-postgres" }, authorize: async () => "admin-1",
      resolveBinding: async () => ({ authorizeAdminMedia: vi.fn().mockResolvedValue({ media: {
        state: "pending", observedContentType: null, observedByteLength: null, observedDigest: null,
      }, open }) } as never),
    })({ method: "GET", headers: {}, query: { mediaRef: MEDIA } } as never, target.res);
    expect(target.out.status).toBe(404); expect(open).not.toHaveBeenCalled();
  });

  it("streams exact observed admin bytes with private headers only", async () => {
    const target = response(); async function* bytes() { yield new Uint8Array([4, 5]); }
    await createAdminOrderReviewMediaBffHandler({
      env: { PLATFORM_BUNDLE: "node-postgres" }, authorize: async () => "admin-1",
      resolveBinding: async () => ({ authorizeAdminMedia: vi.fn().mockResolvedValue({ media: {
        state: "confirmed", observedContentType: "image/webp", observedByteLength: 2, observedDigest: "b".repeat(64),
      }, open: async () => bytes() }) } as never),
    })({ method: "GET", headers: {}, query: { mediaRef: MEDIA } } as never, target.res);
    expect(target.raw.setHeader.mock.calls).toEqual(expect.arrayContaining([
      ["Content-Type", "image/webp"], ["Content-Length", "2"], ["Cache-Control", "private, no-store"],
      ["Vary", "Authorization"], ["X-Content-Type-Options", "nosniff"],
      ["Content-Security-Policy", "sandbox"],
    ]));
    expect(target.raw.setHeader).not.toHaveBeenCalledWith("ETag", expect.anything());
    expect(target.raw.setHeader).not.toHaveBeenCalledWith("Access-Control-Allow-Origin", expect.anything());
  });

  it("does not accumulate slow-client listeners on the admin stream", async () => {
    const target = response();
    target.raw.write.mockImplementation(() => { queueMicrotask(() => target.raw.emit("drain")); return false; });
    async function* bytes() { for (let index = 0; index < 8; index += 1) yield new Uint8Array([index]); }
    await createAdminOrderReviewMediaBffHandler({
      env: { PLATFORM_BUNDLE: "node-postgres" }, authorize: async () => "admin-1",
      resolveBinding: async () => ({ authorizeAdminMedia: vi.fn().mockResolvedValue({ media: {
        state: "stored", observedContentType: "image/png", observedByteLength: 8, observedDigest: "a".repeat(64),
      }, open: async () => bytes() }) } as never),
    })({ method: "GET", headers: {}, query: { mediaRef: MEDIA } } as never, target.res);
    expect(target.raw.write).toHaveBeenCalledTimes(8);
    expect(target.raw.listenerCount("drain") + target.raw.listenerCount("close") + target.raw.listenerCount("error")).toBe(0);
  });
});

const GRANT = "review-grant:123e4567-e89b-12d3-a456-426614174001";
const ACTOR = "admin-1";
const ENV = { PLATFORM_BUNDLE: "node-postgres" };
const STORED = {
  state: "stored",
  observedContentType: "image/png",
  observedByteLength: 3,
  observedDigest: "a".repeat(64),
};

function prepareGet(surface: "customer" | "admin", authorization: ReturnType<typeof vi.fn>) {
  const target = response();
  const handler = surface === "admin"
    ? createAdminOrderReviewMediaBffHandler({
      env: ENV,
      authorize: async () => ACTOR,
      resolveBinding: async () => ({ authorizeAdminMedia: authorization } as never),
    })
    : createOrderReviewMediaBffHandler(async () => ({ authorizeCustomerMedia: authorization } as never), ENV);
  return {
    ...target,
    get(range?: string) {
      return handler({
        method: "GET",
        headers: { authorization: `Bearer ${GRANT}`, range },
        query: { mediaRef: MEDIA },
      } as never, target.res);
    },
  };
}

function expectNoStreamListeners(target: ReturnType<typeof response>) {
  for (const event of ["drain", "close", "error"]) {
    expect(target.raw.listenerCount(event)).toBe(0);
  }
}

describe.each(["customer", "admin"] as const)("%s order review media GET", (surface) => {
  it.each([
    { label: "missing authorization with Range", media: null, range: "bytes=0-1", status: 404 },
    { label: "pending metadata with empty Range", media: { ...STORED, state: "pending" }, range: "", status: 400 },
    { label: "pending metadata without Range", media: { ...STORED, state: "pending" }, range: undefined, status: 404 },
    { label: "missing digest without Range", media: { ...STORED, observedDigest: null }, range: undefined, status: 404 },
  ])("returns $status for $label without opening storage", async ({ media, range, status }) => {
    const open = vi.fn();
    const authorization = vi.fn().mockResolvedValue(media === null ? null : { media, open });
    const target = prepareGet(surface, authorization);

    await target.get(range);

    expect(authorization.mock.calls).toEqual([[surface === "admin" ? ACTOR : GRANT, MEDIA]]);
    expect(target.out.status).toBe(status);
    expect(target.raw.json).toHaveBeenCalledWith(status === 400
      ? { ok: false, error: { code: "BAD_REQUEST", message: "Range requests are not supported", details: undefined } }
      : { ok: false, error: { code: "NOT_FOUND", message: "Order review media unavailable", details: undefined } });
    expect(open).not.toHaveBeenCalled();
    expect(target.raw.write).not.toHaveBeenCalled();
  });

  it("reports an open rejection before setting media headers", async () => {
    const open = vi.fn().mockRejectedValue(new Error("storage unavailable"));
    const target = prepareGet(surface, vi.fn().mockResolvedValue({ media: STORED, open }));

    await target.get();

    expect(target.out.status).toBe(503);
    expect(target.raw.json).toHaveBeenCalledWith({
      ok: false,
      error: { code: "UPSTREAM_UNAVAILABLE", message: "Order review media storage unavailable", details: undefined },
    });
    expect(open).toHaveBeenCalledOnce();
    expect(target.raw.setHeader).not.toHaveBeenCalledWith("Content-Type", STORED.observedContentType);
    expect(target.raw.write).not.toHaveBeenCalled();
    expect(target.raw.destroy).not.toHaveBeenCalled();
  });

  it("waits for drain before reading the next chunk and sends exact headers and bytes", async () => {
    const first = new Uint8Array([0, 127]);
    const second = new Uint8Array([255]);
    const next = vi.fn()
      .mockResolvedValueOnce({ done: false, value: first })
      .mockResolvedValueOnce({ done: false, value: second })
      .mockResolvedValueOnce({ done: true });
    const closeIterator = vi.fn().mockResolvedValue({ done: true });
    const body = { [Symbol.asyncIterator]: () => ({ next, return: closeIterator }) };
    const target = prepareGet(surface, vi.fn().mockResolvedValue({ media: STORED, open: async () => body }));
    target.raw.write.mockReturnValueOnce(false);

    const serving = target.get();
    await vi.waitFor(() => expect(target.raw.listenerCount("drain")).toBe(1));
    expect(next).toHaveBeenCalledOnce();
    expect(target.raw.write.mock.calls).toEqual([[first]]);
    expect(target.raw.end).not.toHaveBeenCalled();

    target.raw.emit("drain");
    await serving;

    expect(target.out.status).toBe(200);
    expect(target.raw.setHeader.mock.calls).toEqual([
      ["Content-Type", "image/png"],
      ["Content-Length", "3"],
      ["Cache-Control", "private, no-store"],
      ["Vary", "Authorization"],
      ["X-Content-Type-Options", "nosniff"],
      ["Content-Security-Policy", "sandbox"],
    ]);
    expect(target.raw.write.mock.calls).toEqual([[first], [second]]);
    expect(target.raw.end).toHaveBeenCalledOnce();
    expect(closeIterator).toHaveBeenCalledOnce();
    expect(target.raw.destroy).not.toHaveBeenCalled();
    expectNoStreamListeners(target);
  });

  it.each(["close", "error"] as const)("releases the iterator if the response emits %s while waiting for drain", async (event) => {
    const cause = new Error("transport unavailable");
    const next = vi.fn().mockResolvedValue({ done: false, value: new Uint8Array([0]) });
    const closeIterator = vi.fn().mockResolvedValue({ done: true });
    const body = { [Symbol.asyncIterator]: () => ({ next, return: closeIterator }) };
    const target = prepareGet(surface, vi.fn().mockResolvedValue({ media: STORED, open: async () => body }));
    target.raw.write.mockReturnValue(false);

    const serving = target.get();
    await vi.waitFor(() => expect(target.raw.listenerCount("drain")).toBe(1));
    target.raw.emit(event, cause);
    await serving;

    expect(next).toHaveBeenCalledOnce();
    expect(closeIterator).toHaveBeenCalledOnce();
    expect(target.raw.destroy).toHaveBeenCalledOnce();
    if (event === "close") {
      expect(target.raw.destroy).toHaveBeenCalledWith(expect.objectContaining({ message: "response_closed" }));
    } else {
      expect(target.raw.destroy.mock.calls[0]?.[0]).toBe(cause);
    }
    expect(target.raw.end).not.toHaveBeenCalled();
    expectNoStreamListeners(target);
  });

  it("releases the iterator and destroys the response if reading the next chunk rejects", async () => {
    const cause = new Error("read failed");
    const next = vi.fn().mockRejectedValue(cause);
    const closeIterator = vi.fn().mockResolvedValue({ done: true });
    const body = { [Symbol.asyncIterator]: () => ({ next, return: closeIterator }) };
    const target = prepareGet(surface, vi.fn().mockResolvedValue({ media: STORED, open: async () => body }));

    await target.get();

    expect(target.out.status).toBe(200);
    expect(closeIterator).toHaveBeenCalledOnce();
    expect(target.raw.destroy).toHaveBeenCalledExactlyOnceWith(cause);
    expect(target.raw.json).not.toHaveBeenCalled();
    expect(target.raw.end).not.toHaveBeenCalled();
    expectNoStreamListeners(target);
  });
});
