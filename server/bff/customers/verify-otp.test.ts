import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VercelRequest, VercelResponse } from "../../_lib/types/vercel.js";
import { createCustomerVerifyOtpRoute } from "./verify-otp.js";

const unitComposition = vi.hoisted(() => ({ enabled: true }));
vi.mock("#deployment-route-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#deployment-route-policy")>();
  return {
    ...actual,
    enforceDeploymentRoutePolicy: (...args: Parameters<typeof actual.enforceDeploymentRoutePolicy>) =>
      unitComposition.enabled || actual.enforceDeploymentRoutePolicy(...args),
  };
});

describe("explicit OTP handler composition", () => {
  const originalFlag = process.env.COMMERCE_V2_W12_CUSTOMER_AUTH_UI;
  beforeAll(() => { process.env.COMMERCE_V2_W12_CUSTOMER_AUTH_UI = "true"; });
  afterAll(() => {
    if (originalFlag === undefined) delete process.env.COMMERCE_V2_W12_CUSTOMER_AUTH_UI;
    else process.env.COMMERCE_V2_W12_CUSTOMER_AUTH_UI = originalFlag;
  });
  it("returns the bounded session from the selected binding", async () => {
    const verifyChallenge = vi.fn().mockResolvedValue({
      accessToken: "signed-session",
      expiresAt: "2099-01-01T00:00:00.000Z",
      user: {
        id: "11111111-1111-4111-8111-111111111111",
        email: "customer@example.invalid",
      },
    });
    const route = createCustomerVerifyOtpRoute(() => ({
      binding: { requestChallenge: vi.fn(), verifyChallenge },
    }));
    const response = createResponse();

    await route(request({ email: "customer@example.invalid", token: "one-time-code-1234" }), response.res);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, data: { accessToken: "signed-session" } });
    expect(verifyChallenge).toHaveBeenCalledWith("one-time-code-1234");
  });

  it("maps used challenges and invalid configuration without exposing details", async () => {
    const used = createResponse();
    await createCustomerVerifyOtpRoute(() => ({
      binding: { requestChallenge: vi.fn(), verifyChallenge: vi.fn().mockResolvedValue(null) },
    }))(request({ email: "customer@example.invalid", token: "used-code-1234567" }), used.res);
    expect(used.status).toBe(401);

    const unavailable = createResponse();
    await createCustomerVerifyOtpRoute(() => ({ error: "customer_session_issuer_invalid" }))(
      request({ email: "customer@example.invalid", token: "configured-code-1" }),
      unavailable.res,
    );
    expect(unavailable.status).toBe(503);
    expect(JSON.stringify(unavailable.body)).not.toContain("PRIVATE_JWK");
  });

  it("refuses email mismatch, cross-origin Origin, non-JSON Content-Type, and rate-limits repeated attempts per IP", async () => {
    const verifyChallenge = vi.fn().mockResolvedValue({
      accessToken: "signed-session",
      expiresAt: "2099-01-01T00:00:00.000Z",
      user: { id: "11111111-1111-4111-8111-111111111111", email: "other@example.invalid" },
    });
    const route = createCustomerVerifyOtpRoute(() => ({
      binding: { requestChallenge: vi.fn(), verifyChallenge },
    }));

    const mismatch = createResponse();
    await route({ ...request({ email: "customer@example.invalid", token: "one-time-code-1234" }), socket: { remoteAddress: "203.0.113.10" } } as unknown as VercelRequest, mismatch.res);
    expect(mismatch.status).toBe(401);

    const badCt = createResponse();
    await route({ ...request({ email: "customer@example.invalid", token: "one-time-code-1234" }), headers: { "content-type": "text/plain" }, socket: { remoteAddress: "203.0.113.11" } } as unknown as VercelRequest, badCt.res);
    expect(badCt.status).toBe(400);

    vi.stubEnv("APP_BASE_URL", "https://shop.example.invalid");
    try {
      const cross = createResponse();
      await route({ ...request({ email: "customer@example.invalid", token: "one-time-code-1234" }), headers: { origin: "https://evil.example" }, socket: { remoteAddress: "203.0.113.12" } } as unknown as VercelRequest, cross.res);
      expect(cross.status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }

    for (let i = 0; i < 10; i += 1) {
      const okAttempt = createResponse();
      await route({ ...request({ email: "customer@example.invalid", token: "one-time-code-1234" }), socket: { remoteAddress: "203.0.113.13" } } as unknown as VercelRequest, okAttempt.res);
    }
    const limited = createResponse();
    await route({ ...request({ email: "customer@example.invalid", token: "one-time-code-1234" }), socket: { remoteAddress: "203.0.113.13" } } as unknown as VercelRequest, limited.res);
    expect(limited.status).toBe(429);
  });
});

describe("public default OTP availability", () => {
  it("refuses before resolving or consuming a supplied challenge binding", async () => {
    unitComposition.enabled = false;
    const verifyChallenge = vi.fn();
    const resolveSession = vi.fn(() => ({ binding: { requestChallenge: vi.fn(), verifyChallenge } }));
    const response = createResponse();
    try {
      await createCustomerVerifyOtpRoute(resolveSession)(
        request({ email: "customer@example.invalid", token: "one-time-code-1234" }),
        response.res,
      );
      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({ ok: false, error: { code: "UPSTREAM_UNAVAILABLE", details: { reason: "adopter_policy_required" } } });
      expect(resolveSession).not.toHaveBeenCalled();
      expect(verifyChallenge).not.toHaveBeenCalled();
    } finally {
      unitComposition.enabled = true;
    }
  });
});

function request(body: unknown): VercelRequest {
  return { method: "POST", query: {}, headers: {}, body } as unknown as VercelRequest;
}

function createResponse() {
  let status = 200;
  let body: unknown;
  const res = {
    statusCode: 200,
    setHeader: vi.fn(),
    status(code: number) { status = code; res.statusCode = code; return res; },
    json(value: unknown) { body = value; return res; },
  } as unknown as VercelResponse;
  return {
    res,
    get status() { return status; },
    get body() { return body; },
  };
}
