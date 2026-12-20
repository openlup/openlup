import { describe, expect, it, vi } from "vitest";
import type { HttpRequest, HttpResponse } from "../../src/http/index.js";
import { createCustomerVerifyOtpHandler } from "../../src/identity/customerVerifyOtpHandler.js";

const VALID_TOKEN = "v".repeat(32);
const INVALID_TOKEN = "x".repeat(32);
const USER_ID = "00000000-0000-4000-8000-000000000001";

function createHandler(env: Record<string, string | undefined> = {}, extractClientIp?: () => string) {
  let currentEmail = "";
  const verifyChallenge = vi.fn(async (token: string) => token === VALID_TOKEN
    ? { accessToken: "synthetic-access", expiresAt: "2030-01-01T00:00:00.000Z", user: { id: USER_ID, email: currentEmail } }
    : null);
  const handler = createCustomerVerifyOtpHandler({
    enabled: () => true, env,
    resolveSession: () => ({ binding: { requestChallenge: vi.fn(), verifyChallenge } }),
    ...(extractClientIp ? { extractClientIp } : {}),
  });
  return async (input: { email: string; token: string; peer: string; origin?: string }) => {
    currentEmail = input.email;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
    const req = {
      method: "POST",
      headers: input.origin ? { origin: input.origin } : {},
      socket: { remoteAddress: input.peer },
      body: { email: input.email, token: input.token },
    } as unknown as HttpRequest;
    await handler(req, res as unknown as HttpResponse);
    return res.status.mock.calls[0]?.[0] as number;
  };
}

describe("customer OTP verification attempt limit", () => {
  it("keeps separate budgets for different e-mails behind one peer address", async () => {
    const verify = createHandler();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await verify({ email: "first@example.test", token: INVALID_TOKEN, peer: "198.51.100.10" })).toBe(401);
    }
    expect(await verify({ email: "second@example.test", token: VALID_TOKEN, peer: "198.51.100.10" })).toBe(200);
  });

  it("refuses the eleventh failed attempt for one e-mail and address", async () => {
    const verify = createHandler();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await verify({ email: "limited@example.test", token: INVALID_TOKEN, peer: "198.51.100.11" })).toBe(401);
    }
    expect(await verify({ email: "limited@example.test", token: VALID_TOKEN, peer: "198.51.100.11" })).toBe(429);
  });

  it("does not charge a successful verification against the budget", async () => {
    const verify = createHandler();
    for (let attempt = 0; attempt < 9; attempt += 1) {
      expect(await verify({ email: "returning@example.test", token: INVALID_TOKEN, peer: "198.51.100.12" })).toBe(401);
    }
    expect(await verify({ email: "returning@example.test", token: VALID_TOKEN, peer: "198.51.100.12" })).toBe(200);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await verify({ email: "returning@example.test", token: INVALID_TOKEN, peer: "198.51.100.12" })).toBe(401);
    }
    expect(await verify({ email: "returning@example.test", token: INVALID_TOKEN, peer: "198.51.100.12" })).toBe(429);
  });

  it("keys the budget on the host-resolved client address rather than the proxy peer", async () => {
    let client = "203.0.113.1";
    const verify = createHandler({}, () => client);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await verify({ email: "proxied@example.test", token: INVALID_TOKEN, peer: "10.0.0.1" })).toBe(401);
    }
    client = "203.0.113.2";
    expect(await verify({ email: "proxied@example.test", token: VALID_TOKEN, peer: "10.0.0.1" })).toBe(200);
  });

  it("stays bounded by evicting the oldest budget", async () => {
    const verify = createHandler();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await verify({ email: "evicted@example.test", token: INVALID_TOKEN, peer: "198.51.100.13" });
    }
    expect(await verify({ email: "evicted@example.test", token: VALID_TOKEN, peer: "198.51.100.13" })).toBe(429);
    for (let index = 0; index < 50_000; index += 1) {
      await verify({ email: `filler-${index}@example.test`, token: INVALID_TOKEN, peer: "198.51.100.14" });
    }
    expect(await verify({ email: "evicted@example.test", token: VALID_TOKEN, peer: "198.51.100.13" })).toBe(200);
  });
});

describe("customer OTP verification Origin policy", () => {
  it("does not refuse on Origin when no allowed origin is configured", async () => {
    const verify = createHandler({});
    expect(await verify({ email: "origin-free@example.test", token: VALID_TOKEN, peer: "198.51.100.20", origin: "https://shop.example.test" })).toBe(200);
  });

  it("still refuses an Origin outside the configured allowlist", async () => {
    const verify = createHandler({ APP_BASE_URL: "https://shop.example.test" });
    expect(await verify({ email: "origin-set@example.test", token: VALID_TOKEN, peer: "198.51.100.21", origin: "https://evil.example.test" })).toBe(403);
    expect(await verify({ email: "origin-set@example.test", token: VALID_TOKEN, peer: "198.51.100.21", origin: "https://shop.example.test" })).toBe(200);
  });
});
