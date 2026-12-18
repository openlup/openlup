import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createSessions, createPostgresSessionStore } from '../host/sessions.ts';
import { createOriginPolicy } from '../host/origin-policy.ts';
import { parseHostArguments } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';
import { createApplication } from '../host/server.ts';
import { pendingBindings } from '../host/bindings.ts';
import { bootstrapInitialAdminIfEmpty, buildHostCapabilities, createMemoryOtpPort, createMockOauthProvider } from '../host/auth-routes.ts';

const identity = { principalId: '11111111-1111-4111-8111-111111111111', email: 'customer@example.test' };
test('opaque sessions preserve native identity, expire, revoke and refuse invented/duplicate cookies', async () => {
  let now = Date.parse('2026-11-02T12:00:00Z');
  const sessions = createSessions(false, () => now);
  const issued = await sessions.issuer('customer').issue(identity);
  const request = { headers: { cookie: sessions.cookie(issued.accessToken).split(';')[0]! } };
  assert.deepEqual(sessions.read(request)?.session, { ...identity, kind: 'customer', expiresAt: issued.expiresAt });
  assert.equal(sessions.read({ headers: { cookie: 'starter_session=' + 'a'.repeat(43) } }), null);
  assert.equal(sessions.read({ headers: { cookie: request.headers.cookie + '; ' + request.headers.cookie } }), null);
  assert.equal(sessions.read({ headers: { cookie: 'customerRef=other; operatorRef=admin' } }), null);
  assert.equal(sessions.read({ headers: {} }), null);
  sessions.revoke(issued.accessToken);
  assert.equal(sessions.read(request), null);
  const operator = await sessions.issuer('operator').issue(identity);
  const operatorRequest = { headers: { cookie: 'starter_session=' + operator.accessToken } };
  assert.equal(sessions.read(operatorRequest)?.session.kind, 'operator');
  now += 3600_000;
  assert.equal(sessions.read(operatorRequest), null);
  sessions.close();
});

test('cookie is Secure exactly for configured HTTPS, host-only and limited to action paths', () => {
  for (const [config, expected] of [[{}, false], [{ publicOrigin: 'http://localhost:8080' }, false],
    [{ publicOrigin: 'https://store.example.test' }, true]] as const) {
    const sessions = createSessions(createOriginPolicy(config, 4319).secureCookies);
    const cookie = sessions.cookie('a'.repeat(43));
    assert.equal(cookie.includes('; Secure'), expected);
    assert.ok(cookie.includes('; HttpOnly; SameSite=Lax;'));
    assert.ok(cookie.includes('; Path=/api/actions;'));
    assert.equal(cookie.includes('Domain='), false);
    assert.ok(sessions.clearCookie().includes('Max-Age=0'));
    assert.equal(sessions.clearCookie().includes('; Secure'), expected);
  }
});

test('runtime URL argument accepts only the passwordless demonstration runtime identity', () => {
  const url = 'postgresql://starter_runtime@database:5432/neutral_store';
  assert.equal(parseHostArguments(['--database-url', url]).databaseUrl, url);
  for (const value of ['not-a-url', 'postgresql://starter_install@database/neutral_store',
    'postgresql://postgres@database/neutral_store', 'postgresql://starter_runtime:secret@database/neutral_store',
    'postgresql://starter_runtime@database/neutral_store?options=role', 'postgresql://starter_runtime@database/other']) {
    assert.throws(() => parseHostArguments(['--database-url', value]), /starter_runtime_connection_required/);
  }
});

test('partitioned session cookies follow framing origin policy', () => {
  const framedOrigin = createOriginPolicy({ publicOrigin: 'https://preview.example.test' }, 4319, undefined, undefined, true);
  assert.equal(framedOrigin.partitionedCookies, true);
  const partitionedSessions = createSessions(framedOrigin.secureCookies, Date.now, { partitioned: framedOrigin.partitionedCookies });
  const cookie = partitionedSessions.cookie('b'.repeat(43));
  assert.ok(cookie.includes('; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age='));
  const defaultOrigin = createOriginPolicy({ publicOrigin: 'https://preview.example.test' }, 4319);
  assert.equal(defaultOrigin.partitionedCookies, undefined);
  const defaultSessions = createSessions(defaultOrigin.secureCookies, Date.now, { partitioned: defaultOrigin.partitionedCookies });
  assert.ok(defaultSessions.cookie('b'.repeat(43)).includes('; HttpOnly; SameSite=Lax; Max-Age='));
});

test('revokeByPrincipal invalidates all active sessions for a principal in MemorySessionStore and PostgresSessionStore', async () => {
  const now = Date.parse('2026-11-02T12:00:00Z');
  const memory = createSessions(false, () => now);
  const s1 = await memory.issuer('customer').issue(identity);
  const s2 = await memory.issuer('customer').issue(identity);
  const other = await memory.issuer('customer').issue({ principalId: '22222222-2222-4222-8222-222222222222', email: 'other@example.test' });
  await memory.revokeByPrincipal(identity.principalId);
  assert.equal(memory.read({ headers: { cookie: `starter_session=${s1.accessToken}` } }), null);
  assert.equal(memory.read({ headers: { cookie: `starter_session=${s2.accessToken}` } }), null);
  assert.equal(memory.read({ headers: { cookie: `starter_session=${other.accessToken}` } })?.session.email, 'other@example.test');
  memory.close();

  const queries: Array<{ sql: string; values: unknown[] | undefined }> = [];
  const rows = new Map<string, { session_id: string; actor_kind: string; principal_id: string; role: string | null; auth_method: string; expires_at: string; revoked_at: string | null }>();
  const mockDb = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      if (sql.includes('platform_session_issue')) {
        const [sid, kind, pid, role, method, _csrf, expiresAt] = values as [string, string, string, string | null, string, string, string];
        rows.set(sid, { session_id: sid, actor_kind: kind, principal_id: pid, role, auth_method: method, expires_at: expiresAt, revoked_at: null });
        return { rows: [] };
      }
      if (sql.includes('platform_session_read')) {
        const [sid, nowIso] = values as [string, string];
        const found = rows.get(sid);
        if (!found || found.revoked_at !== null || Date.parse(found.expires_at) <= Date.parse(nowIso)) return { rows: [{ session: null }] };
        return { rows: [{ session: found }] };
      }
      if (sql.includes('platform_session_revoke_by_principal')) {
        const [pid, nowIso] = values as [string, string];
        for (const r of rows.values()) if (r.principal_id === pid && r.revoked_at === null) r.revoked_at = nowIso;
        return { rows: [] };
      }
      if (sql.includes('platform_session_revoke')) {
        const [sid, nowIso] = values as [string, string];
        const found = rows.get(sid);
        if (found && found.revoked_at === null) found.revoked_at = nowIso;
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const pgSessions = createPostgresSessionStore(mockDb, true, () => now, { partitioned: true });
  const pgIssued = await pgSessions.issuer('operator').issue({ ...identity, role: 'admin', authMethod: 'otp_6d' });
  const active = await pgSessions.read({ headers: { cookie: `starter_session=${pgIssued.accessToken}` } });
  assert.equal(active?.session.principalId, identity.principalId);
  assert.equal(active?.session.role, 'admin');
  assert.ok(pgSessions.cookie(pgIssued.accessToken).includes('Partitioned'));
  await pgSessions.revokeByPrincipal(identity.principalId);
  assert.equal(await pgSessions.read({ headers: { cookie: `starter_session=${pgIssued.accessToken}` } }), null);
  assert.ok(queries.some(q => q.sql.includes('platform_session_revoke_by_principal')));
});

test('auth routes enforce 6-digit OTP lockout, capabilities, and OIDC PKCE state & email_verified', async () => {
  const sessions = createSessions(false);
  const delivered: Array<{ kind: string; email: string; code: string }> = [];
  const otpSecret = 'integration-test-otp-hmac-secret-32c';
  const customerOtp = createMemoryOtpPort({
    kind: 'customer',
    sessions,
    hmacSecret: otpSecret,
    onDelivered: entry => delivered.push(entry),
  });
  const operatorOtp = createMemoryOtpPort({
    kind: 'operator',
    sessions,
    hmacSecret: otpSecret,
    defaultRole: 'admin',
    onDelivered: entry => delivered.push(entry),
  });
  const provider = createMockOauthProvider({ id: 'mock-oidc', label: 'SSO Test' });
  const bindings = pendingBindings();
  bindings.authHandlers = {
    customerOtp,
    operatorOtp,
    oauthProviders: [provider],
    oauthCookieSecret: otpSecret,
    secureCookies: false,
    capabilities: buildHostCapabilities({
      customerOtp: true,
      operatorOtp: true,
      oauthProviders: [provider],
    }),
    async issueOauthSession({ provider: p, email }) {
      const issued = await sessions.issuer('customer').issue({ principalId: identity.principalId, email, authMethod: `oauth:${p}` });
      return { ...issued, cookie: sessions.cookie(issued.accessToken) };
    },
  };
  const cfg = Object.values(configurations)[0]!;
  const server = createApplication(bindings, cfg, 0).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { Origin: base, 'X-Starter-Request': '1', 'Content-Type': 'application/json' };

    const cfgRes = await fetch(`${base}/api/config`);
    const cfgJson = await cfgRes.json() as { capabilities?: { auth?: { customerOtp?: boolean; socialProviders?: Array<{ id: string }> } } };
    assert.equal(cfgJson.capabilities?.auth?.customerOtp, true);
    assert.equal(cfgJson.capabilities?.auth?.socialProviders?.[0]?.id, 'mock-oidc');

    const reqOtp = await fetch(`${base}/api/auth/customer/otp/request`, {
      method: 'POST', headers, body: JSON.stringify({ email: 'buyer@example.test' }),
    });
    assert.equal(reqOtp.status, 202);
    assert.equal(delivered.length, 1);
    const issuedCode = delivered[0]!.code;
    const wrongCode = issuedCode === '000000' ? '000001' : '000000';

    for (let i = 0; i < 4; i++) {
      const bad = await fetch(`${base}/api/auth/customer/otp/verify`, {
        method: 'POST', headers, body: JSON.stringify({ email: 'buyer@example.test', code: wrongCode }),
      });
      assert.equal(bad.status, 401);
    }
    const fifth = await fetch(`${base}/api/auth/customer/otp/verify`, {
      method: 'POST', headers, body: JSON.stringify({ email: 'buyer@example.test', code: wrongCode }),
    });
    assert.equal(fifth.status, 429);
    const lockedBody = await fifth.json() as { code: string };
    assert.equal(lockedBody.code, 'otp_locked');

    // Operator fresh OTP verifies cleanly and sets starter_session cookie
    await fetch(`${base}/api/auth/operator/otp/request`, {
      method: 'POST', headers, body: JSON.stringify({ email: 'admin@example.test' }),
    });
    const opVerify = await fetch(`${base}/api/auth/operator/otp/verify`, {
      method: 'POST', headers, body: JSON.stringify({ email: 'admin@example.test', code: delivered[1]!.code }),
    });
    assert.equal(opVerify.status, 200);
    assert.ok(opVerify.headers.get('set-cookie')?.includes('starter_session='));

    // OIDC PKCE start + state mismatch refusal + valid callback
    const startRes = await new Promise<{ status: number; location: string; cookie: string }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: addr.port, path: '/api/auth/oauth/mock-oidc/start?next=https://evil.test/x', method: 'GET' }, res => {
        const setCookie = res.headers['set-cookie']?.[0] ?? '';
        resolve({ status: res.statusCode!, location: String(res.headers.location ?? ''), cookie: setCookie.split(';')[0]! });
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(startRes.status, 302);
    assert.ok(startRes.cookie.startsWith('openlup_oauth_flow='));
    const authUrl = new URL(startRes.location);
    const state = authUrl.searchParams.get('state')!;

    const badCallback = await fetch(`${base}/api/auth/oauth/mock-oidc/callback?code=mock&state=tampered`, {
      headers: { Cookie: startRes.cookie }, redirect: 'manual',
    });
    assert.equal(badCallback.status, 403);

    const unverifiedCb = await fetch(`${base}/api/auth/oauth/mock-oidc/callback?code=unverified-user&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: startRes.cookie }, redirect: 'manual',
    });
    assert.equal(unverifiedCb.status, 403);
    assert.equal((await unverifiedCb.json() as { code: string }).code, 'oauth_email_unverified');

    const goodCb = await new Promise<{ status: number; location: string; cookies: string[] }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: addr.port,
        path: `/api/auth/oauth/mock-oidc/callback?code=ok&state=${encodeURIComponent(state)}`,
        method: 'GET',
        headers: { Cookie: startRes.cookie },
      }, res => {
        resolve({ status: res.statusCode!, location: String(res.headers.location ?? ''), cookies: res.headers['set-cookie'] ?? [] });
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(goodCb.status, 302);
    assert.equal(goodCb.location, '/account'); // Sanitized from https://evil.test/x
    assert.ok(goodCb.cookies.some(c => c.startsWith('starter_session=') && !c.includes('Max-Age=0')));
  } finally {
    sessions.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('bootstrapInitialAdminIfEmpty provisions initial admin once when operator directory is empty and refuses afterwards', async () => {
  let empty = true;
  const calls: string[] = [];
  const bootstrap = async ({ email }: { email: string }) => {
    calls.push(email);
    if (!empty) throw new Error('OPERATOR_BOOTSTRAP_ALREADY_INITIALIZED');
    empty = false;
    return { principalId: '11111111-1111-4111-8111-111111111111', membershipState: 'invited' };
  };
  assert.equal(await bootstrapInitialAdminIfEmpty({ email: 'other@example.test', initialAdminEmail: 'founder@example.test', bootstrap }), false);
  assert.equal(calls.length, 0);
  assert.equal(await bootstrapInitialAdminIfEmpty({ email: 'Founder@Example.Test', initialAdminEmail: 'founder@example.test', bootstrap }), true);
  assert.deepEqual(calls, ['founder@example.test']);
  assert.equal(await bootstrapInitialAdminIfEmpty({ email: 'founder@example.test', initialAdminEmail: 'founder@example.test', bootstrap }), false);
  assert.deepEqual(calls, ['founder@example.test', 'founder@example.test']);
});
