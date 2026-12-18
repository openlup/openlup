import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createOtpRateLimiter,
  generateOtpSalt,
  generateSixDigitOtp,
  hashOtpCode,
  verifyOtpCode,
} from "../../src/identity/index.js";

describe("OTP salted HMAC-SHA256 hashing and rate limiting", () => {
  const secret = "unit-test-otp-hmac-secret-at-least-32-chars";

  it("generates 6-digit numeric OTPs and refuses bare unsalted digests", () => {
    const code = generateSixDigitOtp();
    expect(code).toMatch(/^\d{6}$/u);
    const salt = generateOtpSalt();
    const hmacDigest = hashOtpCode(secret, salt, code);
    const bareSha256 = createHash("sha256").update(code, "utf8").digest("hex");

    expect(hmacDigest).not.toBe(bareSha256);
    expect(verifyOtpCode(secret, salt, code, hmacDigest)).toBe(true);
    expect(verifyOtpCode(secret, salt, code, bareSha256)).toBe(false);
    expect(verifyOtpCode(secret, `${salt}x`, code, hmacDigest)).toBe(false);
    expect(verifyOtpCode(secret, salt, "000000" === code ? "000001" : "000000", hmacDigest)).toBe(false);
    expect(verifyOtpCode(secret, salt, "abc123", hmacDigest)).toBe(false);
  });

  it("enforces sliding-window per-email and per-IP rate limits with retryAfterSeconds", () => {
    let now = 1_700_000_000_000;
    const limiter = createOtpRateLimiter({ windowMs: 60_000, maxPerEmail: 2, maxPerIp: 3, now: () => now });

    expect(limiter.consume({ email: "buyer@example.test", ip: "127.0.0.1" }).allowed).toBe(true);
    expect(limiter.consume({ email: "buyer@example.test", ip: "127.0.0.1" }).allowed).toBe(true);

    const emailBlocked = limiter.consume({ email: "buyer@example.test", ip: "127.0.0.1" });
    expect(emailBlocked.allowed).toBe(false);
    expect(emailBlocked.retryAfterSeconds).toBe(60);

    // A different email from the same IP still shares the IP quota.
    expect(limiter.consume({ email: "second@example.test", ip: "127.0.0.1" }).allowed).toBe(true);
    const ipBlocked = limiter.consume({ email: "third@example.test", ip: "127.0.0.1" });
    expect(ipBlocked.allowed).toBe(false);

    now += 61_000;
    expect(limiter.consume({ email: "buyer@example.test", ip: "127.0.0.1" }).allowed).toBe(true);
  });
});
