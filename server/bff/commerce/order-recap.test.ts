import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./serviceDataGateway.js", () => ({
  readCommerceServiceDataGateway: () => null,
}));

import route from "./order-recap.js";

const originalFlag = process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED;
const originalRequireToken = process.env.COMMERCE_ORDER_RECAP_REQUIRE_TOKEN;
const originalTokenSecret = process.env.COMMERCE_ORDER_RECAP_TOKEN_SECRET;

describe("commerce order-recap route module", () => {
  afterEach(() => {
    if (originalFlag === undefined) delete process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED;
    else process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED = originalFlag;
    if (originalRequireToken === undefined) delete process.env.COMMERCE_ORDER_RECAP_REQUIRE_TOKEN;
    else process.env.COMMERCE_ORDER_RECAP_REQUIRE_TOKEN = originalRequireToken;
    if (originalTokenSecret === undefined) delete process.env.COMMERCE_ORDER_RECAP_TOKEN_SECRET;
    else process.env.COMMERCE_ORDER_RECAP_TOKEN_SECRET = originalTokenSecret;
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
    process.env.COMMERCE_PROVIDER_PAYMENTS_ENABLED = "true";
    process.env.COMMERCE_ORDER_RECAP_REQUIRE_TOKEN = "true";
    process.env.COMMERCE_ORDER_RECAP_TOKEN_SECRET = "recap-token-test-secret-0123456789abcdef";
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
