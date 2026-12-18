import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { PgQueryExecutor } from '@openlup/platform/data';

export interface NativeSession {
  principalId: string;
  email: string;
  kind: 'customer' | 'operator';
  role?: string;
  authMethod?: string;
  expiresAt: string;
}

const cookieName = 'starter_session';

/** The native redemption path alone receives the issuer; browsers get only an opaque cookie. */
export interface SessionCookieOptions {
  partitioned?: boolean | undefined;
}

export interface SessionStore {
  issuer(kind: NativeSession['kind']): {
    issue(identity: { principalId: string; email: string; role?: string; authMethod?: string }): Promise<{ accessToken: string; expiresAt: string }>;
  };
  read(request: Pick<IncomingMessage, 'headers'>): { token: string; session: NativeSession } | null | Promise<{ token: string; session: NativeSession } | null>;
  revoke(token: string | undefined): void | Promise<void>;
  revokeByPrincipal(principalId: string): Promise<void>;
  cookie(value: string): string;
  clearCookie(): string;
  close(): void | Promise<void>;
}

function formatSessionCookie(value: string, seconds: number, secure: boolean, options: SessionCookieOptions): string {
  if (options.partitioned) {
    return `${cookieName}=${value}; Path=/api/actions; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=${seconds}`;
  }
  return `${cookieName}=${value}; Path=/api/actions; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
}

export function extractSessionToken(request: Pick<IncomingMessage, 'headers'>): string | null {
  const matching = request.headers.cookie?.split(';').map(value => value.trim())
    .filter(value => value.split('=')[0] === cookieName) ?? [];
  if (matching.length !== 1) return null;
  const token = matching[0]!.slice(cookieName.length + 1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return token;
}

export function createSessions(secure: boolean, now: () => number = Date.now, options: SessionCookieOptions = {}) {
  const sessions = new Map<string, NativeSession>();
  const cookie = (value: string, seconds: number) => formatSessionCookie(value, seconds, secure, options);
  return {
    issuer(kind: NativeSession['kind']) {
      return {
        async issue(identity: { principalId: string; email: string; role?: string; authMethod?: string }) {
          for (const [key, value] of sessions) if (Date.parse(value.expiresAt) <= now()) sessions.delete(key);
          if (sessions.size >= 1000) throw new Error('starter_session_capacity_exceeded');
          const accessToken = randomBytes(32).toString('base64url');
          const expiresAt = new Date(now() + 3600_000).toISOString();
          sessions.set(accessToken, {
            principalId: identity.principalId,
            email: identity.email,
            kind,
            ...(identity.role !== undefined ? { role: identity.role } : {}),
            ...(identity.authMethod !== undefined ? { authMethod: identity.authMethod } : {}),
            expiresAt,
          });
          return { accessToken, expiresAt };
        },
      };
    },
    read(request: Pick<IncomingMessage, 'headers'>): { token: string; session: NativeSession } | null {
      const token = extractSessionToken(request);
      if (!token) return null;
      const session = sessions.get(token);
      if (!session) return null;
      if (Date.parse(session.expiresAt) <= now()) { sessions.delete(token); return null; }
      return { token, session };
    },
    revoke(token: string | undefined) { if (token) sessions.delete(token); },
    async revokeByPrincipal(principalId: string): Promise<void> {
      for (const [key, value] of sessions) {
        if (value.principalId === principalId) sessions.delete(key);
      }
    },
    cookie: (value: string) => cookie(value, 3600),
    clearCookie: () => cookie('', 0),
    close: () => sessions.clear(),
  };
}

/** Persistent PostgreSQL SessionStore backed by `public.platform_sessions`. */
export function createPostgresSessionStore(
  executor: PgQueryExecutor,
  secure: boolean,
  now: () => number = Date.now,
  options: SessionCookieOptions = {},
): SessionStore {
  const cookie = (value: string, seconds: number) => formatSessionCookie(value, seconds, secure, options);
  return {
    issuer(kind) {
      return {
        async issue(identity) {
          const accessToken = randomBytes(32).toString('base64url');
          const csrfToken = randomBytes(24).toString('base64url');
          const createdAt = new Date(now());
          const expiresAt = new Date(createdAt.getTime() + 3600_000).toISOString();
          await executor.query(
            `INSERT INTO public.platform_sessions
               (session_id, actor_kind, principal_id, role, auth_method, csrf_token, expires_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
            [
              accessToken,
              kind,
              identity.principalId,
              identity.role ?? null,
              identity.authMethod ?? 'challenge',
              csrfToken,
              expiresAt,
              createdAt.toISOString(),
            ],
          );
          return { accessToken, expiresAt };
        },
      };
    },
    async read(request) {
      const token = extractSessionToken(request);
      if (!token) return null;
      const nowIso = new Date(now()).toISOString();
      const row = (await executor.query(
        `SELECT session_id, actor_kind, principal_id, role, auth_method, expires_at
           FROM public.platform_sessions
          WHERE session_id = $1 AND revoked_at IS NULL AND expires_at > $2::timestamptz
          LIMIT 1`,
        [token, nowIso],
      )).rows[0];
      if (!row) return null;
      return {
        token,
        session: {
          principalId: String(row.principal_id),
          email: '',
          kind: String(row.actor_kind) as 'customer' | 'operator',
          ...(typeof row.role === 'string' && row.role ? { role: row.role } : {}),
          ...(typeof row.auth_method === 'string' && row.auth_method ? { authMethod: row.auth_method } : {}),
          expiresAt: new Date(String(row.expires_at)).toISOString(),
        },
      };
    },
    async revoke(token) {
      if (!token) return;
      await executor.query(
        `UPDATE public.platform_sessions SET revoked_at = COALESCE(revoked_at, $2::timestamptz) WHERE session_id = $1`,
        [token, new Date(now()).toISOString()],
      );
    },
    async revokeByPrincipal(principalId) {
      await executor.query(
        `UPDATE public.platform_sessions SET revoked_at = COALESCE(revoked_at, $2::timestamptz) WHERE principal_id = $1 AND revoked_at IS NULL`,
        [principalId, new Date(now()).toISOString()],
      );
    },
    cookie: (value: string) => cookie(value, 3600),
    clearCookie: () => cookie('', 0),
    close: async () => {},
  };
}
