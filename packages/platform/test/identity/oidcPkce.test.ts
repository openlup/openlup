import { describe, expect, it } from "vitest";
import {
  assertOauthVerifiedEmail,
  clearOauthFlowCookie,
  createPkcePair,
  createVerifierResultOnlyEmailTrustPolicy,
  sanitizeOauthNextPath,
  serializeOauthFlowCookie,
  signOauthFlowCookie,
  verifyOauthFlowCookie,
} from "../../src/identity/index.js";

describe("OIDC PKCE flow state and email_verified enforcement", () => {
  const secret = "oauth-cookie-signing-secret-at-least-32-chars";

  it("generates S256 PKCE pairs and signs/verifies 5-minute flow cookies", () => {
    const pkce = createPkcePair();
    expect(pkce.codeChallengeMethod).toBe("S256");
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);

    const now = 1_700_000_000_000;
    const cookieVal = signOauthFlowCookie(secret, {
      provider: "oidc-test",
      state: pkce.state,
      nonce: pkce.nonce,
      codeVerifier: pkce.codeVerifier,
      next: "/account?tab=orders",
    }, now);

    const ok = verifyOauthFlowCookie(secret, cookieVal, pkce.state, now + 10_000);
    expect(ok).toEqual({
      ok: true,
      payload: {
        provider: "oidc-test",
        state: pkce.state,
        nonce: pkce.nonce,
        codeVerifier: pkce.codeVerifier,
        next: "/account?tab=orders",
        expiresAtMs: now + 300_000,
      },
    });

    expect(verifyOauthFlowCookie(secret, cookieVal, "wrong-state", now + 10_000)).toEqual({ ok: false, code: "oauth_state_mismatch" });
    expect(verifyOauthFlowCookie(secret, cookieVal + "tampered", pkce.state, now + 10_000)).toEqual({ ok: false, code: "oauth_state_invalid" });
    expect(verifyOauthFlowCookie(secret, cookieVal, pkce.state, now + 300_001)).toEqual({ ok: false, code: "oauth_state_expired" });

    const header = serializeOauthFlowCookie(cookieVal, { secure: true });
    expect(header).toContain("Path=/api/auth/oauth");
    expect(header).toContain("HttpOnly; SameSite=Lax; Max-Age=300; Secure");
    expect(clearOauthFlowCookie({ secure: true })).toContain("Max-Age=0");
  });

  it("rejects open redirect targets and unverified OAuth emails", async () => {
    expect(sanitizeOauthNextPath("https://evil.example/steal")).toBe("/account");
    expect(sanitizeOauthNextPath("//evil.example")).toBe("/account");
    expect(sanitizeOauthNextPath("/\\evil")).toBe("/account");
    expect(sanitizeOauthNextPath("/account?section=orders")).toBe("/account?section=orders");

    const trust = createVerifierResultOnlyEmailTrustPolicy();
    expect(await assertOauthVerifiedEmail({ email: "User@Example.Test", emailVerified: true }, trust)).toEqual({
      ok: true,
      email: "user@example.test",
    });
    expect(await assertOauthVerifiedEmail({ email: "user@example.test", emailVerified: false }, trust)).toEqual({
      ok: false,
      code: "oauth_email_unverified",
    });
  });
});
