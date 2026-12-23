import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import {
  OAUTH_FLOW_COOKIE_NAME,
  assertOauthVerifiedEmail,
  clearOauthFlowCookie,
  createOtpRateLimiter,
  createPkcePair,
  createVerifierResultOnlyEmailTrustPolicy,
  generateOtpSalt,
  generateSixDigitOtp,
  hashOtpCode,
  sanitizeOauthNextPath,
  serializeOauthFlowCookie,
  signOauthFlowCookie,
  verifyOauthFlowCookie,
  verifyOtpCode,
  type OtpVerifyResult,
} from '@openlup/platform/identity';
import type { HostCapabilities, SocialAuthProviderCapability } from '../shared/api.ts';
import type { SessionStore } from './sessions.ts';
import { requesterKeyFor } from './bindings.ts';

export interface OauthExchangeResult {
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly providerSubject: string;
}

export interface ConfiguredOauthProvider {
  readonly id: string;
  readonly label: string;
  readonly kind: 'oidc' | 'oauth2';
  authorizeUrl(input: {
    origin: string;
    state: string;
    nonce: string;
    codeChallenge: string;
    codeChallengeMethod: 'S256';
    redirectUri: string;
  }): string;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
    redirectUri: string;
  }): Promise<OauthExchangeResult>;
}

export interface OtpActorPort {
  requestCode(email: string, locale?: string): Promise<{ delivered: boolean; code?: string; expiresAt?: string }>;
  verifyCode(input: { email: string; code: string }): Promise<OtpVerifyResult>;
  issueSession(identity: { principalId: string; email: string; role?: string }): Promise<{ accessToken: string; expiresAt: string; cookie: string }>;
}

export interface HostAuthHandlers {
  readonly customerOtp?: OtpActorPort;
  readonly operatorOtp?: OtpActorPort;
  readonly oauthProviders?: readonly ConfiguredOauthProvider[];
  readonly oauthCookieSecret?: string;
  readonly secureCookies?: boolean;
  readonly capabilities?: HostCapabilities;
  issueOauthSession?(input: {
    provider: string;
    email: string;
    providerSubject: string;
  }): Promise<{ accessToken: string; expiresAt: string; cookie: string } | null>;
}

export function buildHostCapabilities(input: {
  paymentMethods?: boolean;
  invoices?: boolean;
  consentHistory?: boolean;
  privacyDsar?: boolean;
  deliveryAlignment?: boolean;
  subscriptions?: boolean;
  customerOtp?: boolean;
  operatorOtp?: boolean;
  oauthProviders?: readonly ConfiguredOauthProvider[];
} = {}): HostCapabilities {
  const socialProviders: SocialAuthProviderCapability[] = (input.oauthProviders ?? []).map(provider => ({
    id: provider.id,
    label: provider.label,
    kind: provider.kind,
    flow: 'pkce',
  }));
  return {
    account: {
      paymentMethods: input.paymentMethods ?? false,
      invoices: input.invoices ?? true,
      consentHistory: input.consentHistory ?? true,
      privacyDsar: input.privacyDsar ?? true,
      deliveryAlignment: input.deliveryAlignment ?? true,
      subscriptions: input.subscriptions ?? true,
    },
    auth: {
      customerOtp: input.customerOtp ?? false,
      operatorOtp: input.operatorOtp ?? false,
      socialProviders,
    },
  };
}

/** In-memory salted HMAC-SHA256 6-digit OTP store for offline fixture mode and unit tests. */
export function createMemoryOtpPort(options: {
  kind: 'customer' | 'operator';
  sessions: SessionStore;
  hmacSecret: string;
  knownEmails?: readonly string[] | undefined;
  defaultRole?: string | undefined;
  maxAttempts?: number | undefined;
  now?: (() => number) | undefined;
  onDelivered?: ((entry: { kind: 'customer' | 'operator'; email: string; code: string; expiresAt: string }) => void) | undefined;
}): OtpActorPort {
  const maxAttempts = options.maxAttempts ?? 5;
  const now = options.now ?? Date.now;
  const issuer = options.sessions.issuer(options.kind);
  const challenges = new Map<string, {
    salt: string;
    hash: string;
    expiresAtMs: number;
    attempts: number;
    used: boolean;
  }>();
  const known = options.knownEmails
    ? new Set(options.knownEmails.map(item => item.trim().toLowerCase()))
    : null;

  return {
    async requestCode(rawEmail) {
      const email = rawEmail.trim().toLowerCase();
      if (known && !known.has(email)) return { delivered: false };
      const code = generateSixDigitOtp();
      const salt = generateOtpSalt();
      const hash = hashOtpCode(options.hmacSecret, salt, code);
      const expiresAtMs = now() + 600_000;
      const expiresAt = new Date(expiresAtMs).toISOString();
      challenges.set(email, { salt, hash, expiresAtMs, attempts: 0, used: false });
      options.onDelivered?.({ kind: options.kind, email, code, expiresAt });
      return { delivered: true, code, expiresAt };
    },
    async verifyCode({ email: rawEmail, code }) {
      const email = rawEmail.trim().toLowerCase();
      const entry = challenges.get(email);
      if (!entry || entry.used || now() > entry.expiresAtMs) {
        return { ok: false, reason: 'invalid_or_expired' };
      }
      if (entry.attempts >= maxAttempts) {
        return { ok: false, reason: 'locked', remainingAttempts: 0 };
      }
      entry.attempts += 1;
      const matched = verifyOtpCode(options.hmacSecret, entry.salt, code.trim(), entry.hash);
      if (!matched) {
        const remaining = Math.max(0, maxAttempts - entry.attempts);
        return { ok: false, reason: remaining === 0 ? 'locked' : 'invalid_or_expired', remainingAttempts: remaining };
      }
      entry.used = true;
      return {
        ok: true,
        principalId: randomUUID(),
        email,
        ...(options.defaultRole ? { role: options.defaultRole } : {}),
      };
    },
    async issueSession(identity) {
      const issued = await issuer.issue({ ...identity, authMethod: 'otp_6d' });
      return { ...issued, cookie: options.sessions.cookie(issued.accessToken) };
    },
  };
}

/**
 * One-shot Cloud first-admin bootstrap seam: when `OPENLUP_INITIAL_ADMIN_EMAIL` matches
 * the verified/requesting email and no operators exist yet, creates the initial admin
 * invitation via `bootstrapFirstAdministrator`; once >= 1 operator exists, refuses/no-ops.
 */
export async function bootstrapInitialAdminIfEmpty(input: {
  email: string;
  initialAdminEmail?: string;
  bootstrap: (args: { email: string }) => Promise<{ principalId: string; membershipState: string }>;
}): Promise<boolean> {
  const configured = input.initialAdminEmail?.trim().toLowerCase();
  if (!configured) return false;
  const candidate = input.email.trim().toLowerCase();
  if (!candidate || candidate !== configured) return false;
  try {
    await input.bootstrap({ email: candidate });
    return true;
  } catch (error) {
    if (error instanceof Error && (
      error.message === 'OPERATOR_BOOTSTRAP_ALREADY_INITIALIZED'
      || error.message === 'operator_bootstrap_machine_refused'
    )) {
      return false;
    }
    throw error;
  }
}

/** Deterministic mock OIDC PKCE provider for fixture mode and browser tests (loopback only). */
export function createMockOauthProvider(options: {
  id?: string;
  label?: string;
  defaultEmail?: string;
  emailVerified?: boolean;
} = {}): ConfiguredOauthProvider {
  const id = options.id ?? 'fixture-oidc';
  const label = options.label ?? 'Continue with SSO';
  const defaultEmail = options.defaultEmail ?? 'customer@example.test';
  const emailVerified = options.emailVerified ?? true;
  return {
    id,
    label,
    kind: 'oidc',
    authorizeUrl({ origin, state, redirectUri }) {
      const callback = new URL(redirectUri || `/api/auth/oauth/${id}/callback`, origin);
      callback.searchParams.set('code', `mock-code-${id}`);
      callback.searchParams.set('state', state);
      return callback.toString();
    },
    async exchangeCode({ code }) {
      return {
        email: code.includes('unverified') ? 'unverified@example.test' : defaultEmail,
        emailVerified: code.includes('unverified') ? false : emailVerified,
        providerSubject: `mock-sub-${id}`,
      };
    },
  };
}

const otpEmailPattern = /^[^@\s]+@[^@\s]+\.[^@\s]+$/u;
const otpCodePattern = /^\d{6}$/u;
const defaultOtpSecret = randomBytes(32).toString('hex');
const requestRateLimiter = createOtpRateLimiter({ windowMs: 600_000, maxPerEmail: 5, maxPerIp: 20 });
const verifyRateLimiter = createOtpRateLimiter({ windowMs: 600_000, maxPerEmail: 10, maxPerIp: 30 });

function sendJson(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  const bytes = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(bytes)),
    ...headers,
  });
  response.end(bytes);
}

async function readJsonBody(request: IncomingMessage): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; code: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > 16 * 1024) return { ok: false, status: 413, code: 'starter_request_too_large' };
    chunks.push(buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, code: 'starter_input_invalid' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, code: 'starter_input_invalid' };
  }
}

function readCookie(request: IncomingMessage, name: string): string | undefined {
  const matching = request.headers.cookie?.split(';').map(value => value.trim())
    .filter(value => value.startsWith(`${name}=`)) ?? [];
  return matching.length === 1 ? matching[0]!.slice(name.length + 1) : undefined;
}

export async function handleAuthHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  handlers: HostAuthHandlers | undefined,
  options: { padMs?: number; requesterKey?: ((request: IncomingMessage) => string | undefined) | undefined } = {},
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/auth/')) return false;
  const padMs = options.padMs ?? 400;
  const clientIp = (options.requesterKey ?? requesterKeyFor)(request) ?? 'unknown';

  const otpMatch = /^\/api\/auth\/(customer|operator)\/otp\/(request|verify)$/u.exec(url.pathname);
  if (otpMatch) {
    if (request.method !== 'POST') {
      sendJson(response, 405, { ok: false, code: 'method_not_allowed' });
      return true;
    }
    const actorKind = otpMatch[1] as 'customer' | 'operator';
    const step = otpMatch[2] as 'request' | 'verify';
    const port = actorKind === 'customer' ? handlers?.customerOtp : handlers?.operatorOtp;
    if (!port) {
      sendJson(response, 503, { ok: false, code: 'auth_otp_unavailable' });
      return true;
    }
    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
      sendJson(response, parsedBody.status, { ok: false, code: parsedBody.code });
      return true;
    }
    const rawEmail = typeof parsedBody.value.email === 'string' ? parsedBody.value.email.trim().toLowerCase() : '';
    if (!rawEmail || rawEmail.length > 160 || !otpEmailPattern.test(rawEmail)) {
      sendJson(response, 400, { ok: false, code: 'starter_email_invalid' });
      return true;
    }

    if (step === 'request') {
      const rate = requestRateLimiter.consume({ email: rawEmail, ip: clientIp });
      if (!rate.allowed) {
        sendJson(response, 429, { ok: false, code: 'otp_rate_limited', retryAfterSeconds: rate.retryAfterSeconds },
          { 'Retry-After': String(rate.retryAfterSeconds) });
        return true;
      }
      const started = Date.now();
      const locale = parsedBody.value.locale;
      await port.requestCode(rawEmail, typeof locale === 'string' ? locale : undefined);
      const elapsed = Date.now() - started;
      if (padMs > elapsed) await setTimeout(padMs - elapsed);
      sendJson(response, 202, { ok: true, accepted: true });
      return true;
    }

    const rate = verifyRateLimiter.consume({ email: rawEmail, ip: clientIp });
    if (!rate.allowed) {
      sendJson(response, 429, { ok: false, code: 'otp_rate_limited', retryAfterSeconds: rate.retryAfterSeconds },
        { 'Retry-After': String(rate.retryAfterSeconds) });
      return true;
    }
    const rawCode = typeof parsedBody.value.code === 'string' ? parsedBody.value.code.trim() : '';
    if (!otpCodePattern.test(rawCode)) {
      sendJson(response, 400, { ok: false, code: 'otp_code_invalid' });
      return true;
    }
    const verification = await port.verifyCode({ email: rawEmail, code: rawCode });
    if (!verification.ok) {
      const status = verification.reason === 'locked' ? 429 : 401;
      sendJson(response, status, {
        ok: false,
        code: verification.reason === 'locked' ? 'otp_locked' : 'otp_invalid_or_expired',
        ...(verification.remainingAttempts !== undefined ? { remainingAttempts: verification.remainingAttempts } : {}),
      });
      return true;
    }
    const issued = await port.issueSession({
      principalId: verification.principalId,
      email: verification.email,
      ...(verification.role ? { role: verification.role } : {}),
    });
    response.setHeader('Set-Cookie', issued.cookie);
    sendJson(response, 200, {
      ok: true,
      expiresAt: issued.expiresAt,
      user: { id: verification.principalId, email: verification.email },
    });
    return true;
  }

  const oauthMatch = /^\/api\/auth\/oauth\/([a-z0-9][a-z0-9_-]*)\/(start|callback)$/u.exec(url.pathname);
  if (oauthMatch) {
    if (request.method !== 'GET') {
      sendJson(response, 405, { ok: false, code: 'method_not_allowed' });
      return true;
    }
    const providerId = oauthMatch[1]!;
    const phase = oauthMatch[2] as 'start' | 'callback';
    const provider = handlers?.oauthProviders?.find(item => item.id === providerId);
    const cookieSecret = handlers?.oauthCookieSecret ?? defaultOtpSecret;
    const secure = handlers?.secureCookies ?? false;
    if (!provider) {
      sendJson(response, 404, { ok: false, code: 'oauth_provider_unknown' });
      return true;
    }
    const redirectUri = `${url.origin}/api/auth/oauth/${provider.id}/callback`;

    if (phase === 'start') {
      const pkce = createPkcePair();
      const next = sanitizeOauthNextPath(url.searchParams.get('next'), '/account');
      const signed = signOauthFlowCookie(cookieSecret, {
        provider: provider.id,
        state: pkce.state,
        nonce: pkce.nonce,
        codeVerifier: pkce.codeVerifier,
        next,
      });
      const location = provider.authorizeUrl({
        origin: url.origin,
        state: pkce.state,
        nonce: pkce.nonce,
        codeChallenge: pkce.codeChallenge,
        codeChallengeMethod: pkce.codeChallengeMethod,
        redirectUri,
      });
      response.writeHead(302, {
        Location: location,
        'Set-Cookie': serializeOauthFlowCookie(signed, { secure }),
      });
      response.end();
      return true;
    }

    const stateParam = url.searchParams.get('state') ?? undefined;
    const codeParam = url.searchParams.get('code') ?? undefined;
    const flow = verifyOauthFlowCookie(cookieSecret, readCookie(request, OAUTH_FLOW_COOKIE_NAME), stateParam);
    const clearCookie = clearOauthFlowCookie({ secure });
    if (!flow.ok || flow.payload.provider !== provider.id || !codeParam) {
      response.setHeader('Set-Cookie', clearCookie);
      sendJson(response, 403, { ok: false, code: flow.ok ? 'oauth_code_missing' : flow.code });
      return true;
    }
    const claims = await provider.exchangeCode({
      code: codeParam,
      codeVerifier: flow.payload.codeVerifier,
      nonce: flow.payload.nonce,
      redirectUri,
    });
    const verifiedEmail = await assertOauthVerifiedEmail(claims, createVerifierResultOnlyEmailTrustPolicy());
    if (!verifiedEmail.ok) {
      response.setHeader('Set-Cookie', clearCookie);
      sendJson(response, 403, { ok: false, code: verifiedEmail.code });
      return true;
    }
    if (!handlers?.issueOauthSession) {
      response.setHeader('Set-Cookie', clearCookie);
      sendJson(response, 503, { ok: false, code: 'oauth_session_binding_unavailable' });
      return true;
    }
    const session = await handlers.issueOauthSession({
      provider: provider.id,
      email: verifiedEmail.email,
      providerSubject: claims.providerSubject,
    });
    if (!session) {
      response.setHeader('Set-Cookie', clearCookie);
      sendJson(response, 403, { ok: false, code: 'oauth_account_not_admitted' });
      return true;
    }
    response.writeHead(302, {
      Location: sanitizeOauthNextPath(flow.payload.next, '/account'),
      'Set-Cookie': [clearCookie, session.cookie],
    });
    response.end();
    return true;
  }

  return false;
}
