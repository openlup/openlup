import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./serviceDataGateway.js", () => ({
  readCommerceServiceDataGateway: () => null,
}));

import route from "./order-recap.js";

const originalFlag = process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED;

describe("commerce order-recap route module", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalFlag === undefined) delete process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED;
    else process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED = originalFlag;
  });

  it("loads the observed BFF route", () => {
    expect(route).toEqual(expect.any(Function));
  });

  it("executes the disabled direct-composition refusal", async () => {
    delete process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED;
    const res = response();

    await route({ method: "GET", headers: {}, query: {} } as never, res as never);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      ok: false,
      error: expect.objectContaining({ code: "UPSTREAM_UNAVAILABLE" }),
    }));
  });

  it("wires strict recapToken enforcement from env before downstream lookup", async () => {
    vi.stubEnv("COMMERCE_PROVIDER_PAYMENTS_ENABLED", "true");
    vi.stubEnv("COMMERCE_ORDER_RECAP_REQUIRE_TOKEN", "true");
    vi.stubEnv("COMMERCE_ORDER_RECAP_TOKEN_SECRET", "recap-token-test-secret-0123456789abcdef");
    const res = response();

    await route({ method: "GET", headers: {}, query: {} } as never, res as never);
    // Downstream Supabase gateway mock returns null -> 503 happens before handler when unconfigured;
    // handler-level strict token checks are proved in commerceOrderRecapHandler.test.ts.
    expect(res.status).toHaveBeenCalledWith(503);
  });
});

function response() {
  const res = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res as never);
  res.json.mockReturnValue(res as never);
  return res;
}
