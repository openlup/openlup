import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { assessEmailTrust, type EmailTrustPolicy } from "./emailTrustPolicy.js";
import type { EmailTrustFailureCode } from "./contracts/emailTrust.js";

export const OAUTH_FLOW_COOKIE_NAME = "openlup_oauth_flow";
// settings-candidate: excluded (ephemeral 5-minute OIDC PKCE state cookie lifetime; not a merchant policy setting)
export const OAUTH_FLOW_TTL_SECONDS = 300;

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
  readonly state: string;
  readonly nonce: string;
}

export interface OauthFlowStatePayload {
  readonly provider: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly next: string;
  readonly expiresAtMs: number;
}

/** Generates a PKCE S256 verifier/challenge pair plus CSRF state and OIDC nonce. */
export function createPkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
    state: randomBytes(32).toString("base64url"),
    nonce: randomBytes(32).toString("base64url"),
  };
}

/** Ensures OAuth ?next= targets only safe relative application paths on the admitted host. */
export function sanitizeOauthNextPath(rawNext: string | null | undefined, fallback = "/account"): string {
  if (typeof rawNext !== "string") return fallback;
  const trimmed = rawNext.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return fallback;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return fallback;
  }
  try {
    const url = new URL(trimmed, "https://openlup.invalid");
    if (url.origin !== "https://openlup.invalid") return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

export function signOauthFlowCookie(
  secret: string,
  payload: Omit<OauthFlowStatePayload, "expiresAtMs">,
  nowMs = Date.now(),
  ttlMs = OAUTH_FLOW_TTL_SECONDS * 1000,
): string {
  if (!secret || secret.trim().length < 16) throw new Error("oauth_cookie_secret_invalid");
  const fullPayload: OauthFlowStatePayload = { ...payload, expiresAtMs: nowMs + ttlMs };
  const body = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(body, "utf8").digest("base64url");
  return `${body}.${sig}`;
}

export type VerifyOauthFlowCookieResult =
  | { readonly ok: true; readonly payload: OauthFlowStatePayload }
  | { readonly ok: false; readonly code: "oauth_state_missing" | "oauth_state_invalid" | "oauth_state_expired" | "oauth_state_mismatch" };

export function verifyOauthFlowCookie(
  secret: string,
  rawCookieValue: string | undefined,
  expectedState: string | undefined,
  nowMs = Date.now(),
): VerifyOauthFlowCookieResult {
  if (!rawCookieValue) return { ok: false, code: "oauth_state_missing" };
  const parts = rawCookieValue.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1] || !secret) {
    return { ok: false, code: "oauth_state_invalid" };
  }
  const [body, suppliedSig] = parts;
  const expectedSig = createHmac("sha256", secret).update(body, "utf8").digest("base64url");
  const suppliedBuf = Buffer.from(suppliedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
    return { ok: false, code: "oauth_state_invalid" };
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<OauthFlowStatePayload>;
    if (
      typeof parsed.provider !== "string"
      || typeof parsed.state !== "string"
      || typeof parsed.nonce !== "string"
      || typeof parsed.codeVerifier !== "string"
      || typeof parsed.next !== "string"
      || typeof parsed.expiresAtMs !== "number"
    ) {
      return { ok: false, code: "oauth_state_invalid" };
    }
    if (nowMs > parsed.expiresAtMs) {
      return { ok: false, code: "oauth_state_expired" };
    }
    const stateBuf = Buffer.from(parsed.state, "utf8");
    const expectedStateBuf = Buffer.from(expectedState ?? "", "utf8");
    if (!expectedState || stateBuf.length !== expectedStateBuf.length || !timingSafeEqual(stateBuf, expectedStateBuf)) {
      return { ok: false, code: "oauth_state_mismatch" };
    }
    return { ok: true, payload: parsed as OauthFlowStatePayload };
  } catch {
    return { ok: false, code: "oauth_state_invalid" };
  }
}

export function serializeOauthFlowCookie(value: string, options: { secure: boolean; maxAgeSeconds?: number }): string {
  const maxAge = options.maxAgeSeconds ?? OAUTH_FLOW_TTL_SECONDS;
  return `${OAUTH_FLOW_COOKIE_NAME}=${value}; Path=/api/auth/oauth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${options.secure ? "; Secure" : ""}`;
}

export function clearOauthFlowCookie(options: { secure: boolean }): string {
  return serializeOauthFlowCookie("", { secure: options.secure, maxAgeSeconds: 0 });
}

export async function assertOauthVerifiedEmail(
  claims: { email: string | null; emailVerified: boolean },
  trustPolicy: EmailTrustPolicy,
): Promise<{ readonly ok: true; readonly email: string } | { readonly ok: false; readonly code: "oauth_email_unverified" | EmailTrustFailureCode }> {
  const trust = await assessEmailTrust(trustPolicy);
  if (!trust.trusted) return { ok: false, code: trust.code };
  const normalized = claims.email?.trim().toLowerCase() ?? "";
  if (!claims.emailVerified || !normalized || !normalized.includes("@")) {
    return { ok: false, code: "oauth_email_unverified" };
  }
  return { ok: true, email: normalized };
}
