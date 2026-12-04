import { afterEach, describe, expect, it, vi } from "vitest";
import { BffClientError } from "@/lib/bff/client";
import {
  channelIngestNeedsAttention,
  channelOrderOpsResponseSchema,
  getAdminChannelOrderOps,
} from "./channelOpsClient.js";

const ok = {
  contractVersion: "channels.ops.v1",
  orderId: "order-1",
  channel: { slug: "sim-market", displayName: "Simulator market", status: "active" },
  ingest: {
    ledgerId: "ledger-1",
    status: "done",
    externalOrderRef: "SIM-1001",
    externalOrderRevision: "r1",
    lastError: null,
    updatedAt: "2026-08-14T09:00:00.000Z",
  },
  openQuarantineCount: 0,
};

afterEach(() => vi.unstubAllGlobals());

function stubFetch(response: {
  ok: boolean;
  status: number;
  body: unknown;
  headers?: HeadersInit;
}) {
  const headers = new Headers(response.headers);
  const fetchMock = vi.fn(async () => ({
    ok: response.ok,
    status: response.status,
    headers,
    json: async () => response.body,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("channel operations client", () => {
  it("accepts the full answer and a storefront order alike", () => {
    expect(channelOrderOpsResponseSchema.safeParse(ok).success).toBe(true);
    expect(
      channelOrderOpsResponseSchema.safeParse({
        ...ok,
        channel: null,
        ingest: null,
      }).success,
    ).toBe(true);
  });

  it("refuses a negative drawer count", () => {
    expect(
      channelOrderOpsResponseSchema.safeParse({ ...ok, openQuarantineCount: -1 }).success,
    ).toBe(false);
  });

  it("names only the statuses where a run stopped and waits for a person", () => {
    expect(channelIngestNeedsAttention("blocked_stock")).toBe(true);
    expect(channelIngestNeedsAttention("quarantined")).toBe(true);
    expect(channelIngestNeedsAttention("failed")).toBe(true);
    expect(channelIngestNeedsAttention("done")).toBe(false);
    expect(channelIngestNeedsAttention("reserved")).toBe(false);
    // An order with no ledger row is not "in trouble"; it has no run at all.
    expect(channelIngestNeedsAttention(undefined)).toBe(false);
    expect(channelIngestNeedsAttention(null)).toBe(false);
  });

  it("sends the bearer token and the order id, and parses the envelope", async () => {
    const token = ["token", "1"].join("-");
    const fetchMock = stubFetch({ ok: true, status: 200, body: { ok: true, data: ok } });
    await expect(getAdminChannelOrderOps(token, "order 1")).resolves.toEqual({
      kind: "ok",
      data: ok,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("orderId=order%201");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
  });

  it("throws BffClientError on a refused read rather than returning an empty panel", async () => {
    const token = ["token", "1"].join("-");
    stubFetch({
      ok: false,
      status: 403,
      body: { ok: false, error: { code: "FORBIDDEN", message: "Forbidden" } },
      headers: { "x-request-id": "node:ops-403" },
    });
    const caught = await getAdminChannelOrderOps(token, "order-1").catch((error) => error);
    expect(caught).toBeInstanceOf(BffClientError);
    expect(caught).toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      requestId: "node:ops-403",
    });
  });

  it("throws INVALID_RESPONSE when the envelope says ok but carries no data or omits error", async () => {
    const token = ["token", "1"].join("-");
    stubFetch({ ok: true, status: 200, body: { ok: false, data: ok } });
    await expect(getAdminChannelOrderOps(token, "order-1")).rejects.toMatchObject({
      name: "BffClientError",
      status: 200,
      code: "INVALID_RESPONSE",
    });

    stubFetch({ ok: true, status: 200, body: { ok: true } });
    await expect(getAdminChannelOrderOps(token, "order-1")).rejects.toMatchObject({
      name: "BffClientError",
      status: 200,
      code: "INVALID_RESPONSE",
    });
  });

  // A deployment that has switched the feature off refuses every call, and that refusal is a
  // decision rather than an outage. It has to survive the trip to the caller as one.
  it("reports a switched-off deployment as disabled instead of throwing", async () => {
    const token = ["token", "1"].join("-");
    stubFetch({
      ok: false,
      status: 503,
      body: {
        ok: false,
        error: {
          code: "UPSTREAM_UNAVAILABLE",
          message: "Channel operations are disabled",
          details: { reason: "feature_flag_disabled" },
        },
      },
    });
    await expect(getAdminChannelOrderOps(token, "order-1")).resolves.toEqual({
      kind: "disabled",
    });
  });

  // The whole risk of the quiet path: a real upstream failure answers 503 too, and must not be
  // mistaken for the switched-off one on the strength of the status alone.
  it("still throws BffClientError on a 503 that names no reason", async () => {
    const token = ["token", "1"].join("-");
    stubFetch({
      ok: false,
      status: 503,
      body: { ok: false, error: { code: "UPSTREAM_UNAVAILABLE", message: "Upstream is down" } },
    });
    const caught = await getAdminChannelOrderOps(token, "order-1").catch((error) => error);
    expect(caught).toBeInstanceOf(BffClientError);
    expect(caught).toMatchObject({
      status: 503,
      code: "UPSTREAM_UNAVAILABLE",
    });
  });

  it("still throws BffClientError on a 503 that names a different reason", async () => {
    const token = ["token", "1"].join("-");
    stubFetch({
      ok: false,
      status: 503,
      body: {
        ok: false,
        error: {
          code: "UPSTREAM_UNAVAILABLE",
          message: "Invalid channel operations response",
          details: { reason: "invalid_response" },
        },
      },
    });
    const caught = await getAdminChannelOrderOps(token, "order-1").catch((error) => error);
    expect(caught).toBeInstanceOf(BffClientError);
    expect(caught).toMatchObject({
      status: 503,
      code: "UPSTREAM_UNAVAILABLE",
    });
  });

  it("throws BffClientError with INVALID_RESPONSE and requestId on a non-JSON 502 response", async () => {
    const token = ["token", "2"].join("-");
    const fetcher = vi.fn().mockResolvedValue(
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html", "x-request-id": "node:ops-502" },
      }),
    );

    const caught = await getAdminChannelOrderOps(token, "order-1", { fetcher }).catch(
      (error) => error,
    );
    expect(caught).toBeInstanceOf(BffClientError);
    expect(caught).toMatchObject({
      status: 502,
      code: "INVALID_RESPONSE",
      requestId: "node:ops-502",
    });
  });

  it("forwards AbortSignal and custom headers via BffRequestOptions and rethrows AbortError", async () => {
    const token = ["token", "3"].join("-");
    const controller = new AbortController();
    const abortError = new DOMException("aborted", "AbortError");
    const fetcher = vi.fn().mockImplementation((_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
      expect(headers.get("x-caller")).toBe("panel");
      expect(init?.signal).toBe(controller.signal);
      controller.abort();
      return Promise.reject(abortError);
    });

    const caught = await getAdminChannelOrderOps(token, "order-1", {
      fetcher,
      signal: controller.signal,
      headers: { "x-caller": "panel" },
    }).catch((error) => error);

    expect(caught).toBe(abortError);
    expect(caught).not.toBeInstanceOf(BffClientError);
  });
});
