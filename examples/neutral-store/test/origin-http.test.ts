import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { env } from 'node:process';
import { createServer, connect } from 'node:net';
import { configurations } from './fixtures/demo-mode.ts';
import { childScope, childTestTimeoutMs, type ChildScope } from './child-signal.ts';
import { createApplication } from '../host/server.ts';
import { pendingBindings } from '../host/bindings.ts';
import { applyEnvPublicOrigin, parsePortableHostArguments, resolvePortableHostEnv } from '../host/origin-policy.ts';
import { parseQuoteAcceptanceKeyring, readQuoteAcceptanceKeyringFromEnv, resolvePersistedQuoteKeyring } from '../host/quote-secret.ts';
import { assertRestrictedRuntimeRole } from '../host/runtime-database.ts';
import { parseHostArguments } from '../shared/config.ts';

const root = new URL('../', import.meta.url).pathname;
async function fixture(origin?: unknown, insecure?: boolean) {
  await mkdir(resolve(root, '.context'), { recursive: true });
  const directory = await mkdtemp(resolve(root, '.context/origin-'));
  for (const path of ['host', 'shared', 'owned', 'installation', 'lifecycle.mjs', 'lifecycle-backup.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs'])
    await cp(resolve(root, path), resolve(directory, path), { recursive: true });
  await rm(resolve(directory, 'owned/storefront-proof.json'), { force: true });
  await writeFile(resolve(directory, 'package.json'), '{"type":"module"}');
  const config = structuredClone(Object.values(configurations)[0]!);
  if (origin !== undefined) config.publicOrigin = origin as string;
  if (insecure !== undefined) config.allowInsecurePublicOrigin = insecure;
  await writeFile(resolve(directory, 'owned/store.config.ts'),
    `export const configurations = { demo: ${JSON.stringify(config)} };
export const defaultConfigurationId = 'demo';
export function selectConfiguration() { return configurations.demo; }
`);
  return directory;
}
async function start(children: ChildScope, directory: string, ...args: string[]) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const host = children.watch(process.execPath, ['--experimental-strip-types', 'host/server.ts', '--port', String(port), ...args],
    { cwd: directory });
  try { await host.line(new RegExp(`^Neutral store local candidate: http://127\\.0\\.0\\.1:${port}$`, 'u')); }
  catch (error) { await host.stop(); throw error; }
  return { port, close: async () => { await host.stop(); } };
}
function http(port: number, method: string, path: string, headers: string[]) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let bytes = '';
    socket.setTimeout(10_000, () => socket.destroy(new Error('HTTP timeout')));
    socket.on('error', reject);
    socket.on('data', chunk => { bytes += String(chunk); });
    socket.on('end', () => {
      try { const split = bytes.indexOf('\r\n\r\n');
        resolve({ status: Number(bytes.split(' ')[1]), body: JSON.parse(bytes.slice(split + 4)) });
      } catch (error) { reject(error); }
    });
    socket.on('connect', () => socket.end(`${method} ${path} HTTP/1.1\r\n${headers.join('\r\n')}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}`));
  });
}
const write = (host: string, origin?: string) => [`Host: ${host}`, ...(origin === undefined ? [] : [`Origin: ${origin}`]),
  'X-Starter-Request: 1', 'Content-Type: application/json', 'Idempotency-Key: origin-policy-test-123456'];

for (const configured of [false, true]) test(`real HTTP origin boundary: ${configured ? 'configured HTTPS' : 'default loopback'}`, { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const directory = await fixture(configured ? 'https://store.example.test' : undefined);
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(children, directory);
    const host = configured ? 'store.example.test' : `localhost:${server.port}`;
    const origin = configured ? 'https://store.example.test' : `http://${host}`;
    const action = '/api/actions/application.status';
    const positive = await http(server.port, 'POST', action, write(host, origin));
    assert.equal(positive.status, 200);
    assert.equal((positive.body as { ok: boolean }).ok, true);
    if (!configured) assert.equal((await http(server.port, 'GET', '/api/config', [`Host: 127.0.0.1:${server.port}`])).status, 200);
    for (const unknown of configured
      ? ['unknown.test', 'store.example.test.evil.test', 'evilstore.example.test', 'store.example.test:443']
      : [`unknown.test:${server.port}`, `localhost.evil.test:${server.port}`, `127.0.0.1.evil.test:${server.port}`,
        `evillocalhost:${server.port}`, `evil127.0.0.1:${server.port}`]) {
      await t.test(`Host refuses ${unknown}`, async () => {
        assert.partialDeepStrictEqual(await http(server!.port, 'GET', '/api/config', [`Host: ${unknown}`, `X-Forwarded-Host: ${host}`]),
          { status: 403, body: { ok: false, code: 'starter_local_host_required' } });
      });
    }
    const wrongPort = new URL(origin);
    wrongPort.port = '8443';
    for (const wrong of [undefined, 'null', origin.replace(/^https?/, configured ? 'http' : 'https'), wrongPort.origin, 'https://other.test']) {
      await t.test(`Origin refuses ${String(wrong)}`, async () => {
        assert.partialDeepStrictEqual(await http(server!.port, 'POST', action, write(host, wrong)),
          { status: 403, body: { ok: false, code: 'starter_same_origin_required' } });
      });
    }
    for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      assert.partialDeepStrictEqual(await http(server.port, method, '/outside-actions', write(host)),
        { status: 403, body: { ok: false, code: 'starter_same_origin_required' } });
    }
    assert.partialDeepStrictEqual(await http(server.port, 'GET', '/api/config', [`Host: ${host}`, `Host: ${host}`]),
      { status: 403, body: { ok: false, code: 'starter_local_host_required' } });
    assert.partialDeepStrictEqual(await http(server.port, 'POST', action, [...write(host, origin), `Origin: ${origin}`]),
      { status: 403, body: { ok: false, code: 'starter_same_origin_required' } });
    assert.partialDeepStrictEqual(await http(server.port, 'POST', action, write(host, `${origin},${origin}`)),
      { status: 403, body: { ok: false, code: 'starter_same_origin_required' } });
    assert.partialDeepStrictEqual(await http(server.port, 'GET', '/api/config', [`Host: ${host}`, `Origin: ${origin}`, `Origin: ${origin}`]),
      { status: 403, body: { ok: false, code: 'starter_same_origin_required' } });
    for (const header of ['X-Starter-Request: 1', 'Content-Type: application/json']) {
      assert.equal((await http(server.port, 'POST', action, write(host, origin).filter(value => value !== header))).status, 403);
    }
  } finally { await server?.close(); await rm(directory, { recursive: true, force: true }); }
});

test('host and lifecycle both refuse invalid origin before listening or Docker', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const directory = await fixture('http://store.example.test');
  try {
    const bin = resolve(directory, 'bin');
    await mkdir(bin);
    await writeFile(resolve(bin, 'docker'), '#!/bin/sh\nprintf invoked > "$0.called"\nexit 91\n', { mode: 0o755 });
    for (const args of [['--experimental-strip-types', 'host/server.ts'], ['lifecycle.mjs', 'up']]) {
      const refused = await children.run(process.execPath, args, { cwd: directory, env: { PATH: bin } });
      assert.notEqual(refused.status, 0, refused.stderr);
      assert.match(refused.stderr, /starter_public_origin_tls_required/u);
    }
    await assert.rejects(access(resolve(bin, 'docker.called')));
  } finally { await rm(directory, { recursive: true, force: true }); }
  const allowed = await fixture('http://store.example.test', true);
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try { server = await start(children, allowed);
    assert.equal((await http(server.port, 'POST', '/api/actions/application.status', write('store.example.test', 'http://store.example.test'))).status, 200);
  } finally { await server?.close(); await rm(allowed, { recursive: true, force: true }); }
});

test('a development proxy preserves the declared loopback authority and origin', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const directory = await fixture();
  try {
    const authority = 'localhost:4321';
    const origin = `http://${authority}`;
    const server = await start(children, directory, '--dev-origin', origin);
    try {
      const action = '/api/actions/application.status';
      assert.equal((await http(server.port, 'POST', action, write(authority, origin))).status, 200);
      const refused = await http(server.port, 'POST', action, write(authority, 'http://localhost:4322'));
      assert.equal(refused.status, 403);
      assert.match((refused.body as { fix: string }).fix, /preserve the original Host and Origin/u);
      assert.equal((await http(server.port, 'POST', action, write('localhost:4322', 'http://localhost:4322'))).status, 403);
    } finally { await server.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function rawHttp(port: number, method: string, path: string, headers: string[]) {
  return new Promise<{ status: number; headers: string; body: string }>((resolveReq, rejectReq) => {
    const socket = connect(port, '127.0.0.1');
    let bytes = '';
    socket.setTimeout(10_000, () => socket.destroy(new Error('HTTP timeout')));
    socket.on('error', rejectReq);
    socket.on('data', chunk => { bytes += String(chunk); });
    socket.on('end', () => {
      const split = bytes.indexOf('\r\n\r\n');
      resolveReq({ status: Number(bytes.split(' ')[1]), headers: bytes.slice(0, split), body: bytes.slice(split + 4) });
    });
    socket.on('connect', () => socket.end(`${method} ${path} HTTP/1.1\r\n${headers.join('\r\n')}\r\nConnection: close\r\n\r\n`));
  });
}

test('Host-agnostic /healthz succeeds for GET/HEAD, rejects other methods, enforces /api/config Host, and leaks no secrets on 503', async () => {
  let healthy = true;
  const baseConfig = { ...structuredClone(Object.values(configurations)[0]!), publicOrigin: 'https://shop.example.test' };
  const bindings = {
    ...pendingBindings(),
    async checkHealth() {
      if (!healthy) throw new Error('postgresql://app_user:topsecret@db.example.test:5432/store?sslmode=require');
      return true;
    },
  };
  const server = createApplication(bindings, baseConfig, 0, { dataMode: 'database' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  try {
    const okGet = await rawHttp(port, 'GET', '/healthz', ['Host: internal.paas.local']);
    assert.equal(okGet.status, 200);
    assert.equal(okGet.body, '{"ok":true}');
    assert.doesNotMatch(okGet.headers, /set-cookie/iu);

    const okHead = await rawHttp(port, 'HEAD', '/healthz', ['Host: arbitrary.internal:8080']);
    assert.equal(okHead.status, 200);
    assert.equal(okHead.body, '');

    const dupHost = await rawHttp(port, 'GET', '/healthz', ['Host: one.local', 'Host: two.local']);
    assert.equal(dupHost.status, 200);
    assert.equal(dupHost.body, '{"ok":true}');

    const postRefused = await rawHttp(port, 'POST', '/healthz', ['Host: internal.paas.local']);
    assert.equal(postRefused.status, 405);
    assert.match(postRefused.headers, /^allow:\s*GET, HEAD\r?$/imu);
    assert.deepEqual(JSON.parse(postRefused.body), { ok: false, code: 'method_not_allowed' });

    for (const bypass of ['/healthz/extra', '/healthz/../api/config', '/api/config']) {
      const refused = await rawHttp(port, 'GET', bypass, ['Host: internal.paas.local']);
      assert.equal(refused.status, 403, bypass);
      assert.equal((JSON.parse(refused.body) as { code: string }).code, 'starter_local_host_required');
    }

    healthy = false;
    const unhealthy = await rawHttp(port, 'GET', '/healthz', ['Host: internal.paas.local']);
    assert.equal(unhealthy.status, 503);
    assert.equal(unhealthy.body, '{"ok":false}');
    assert.doesNotMatch(unhealthy.body + unhealthy.headers, /topsecret|app_user|sslmode|db\.example\.test/iu);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
});

test('portable host env resolves PORT, TLS DATABASE_URL, OPENLUP_PUBLIC_ORIGIN, secrets, persisted keyring, and restricted role checks', async () => {
  const parsedDefault = parseHostArguments([], true, false);
  const resolved = resolvePortableHostEnv(parsedDefault, [], {
    PORT: '8080',
    OPENLUP_CONFIGURATION: 'supplements',
    DATABASE_URL: 'postgresql://app_rt:pw@db.example.test:5432/shop?sslmode=verify-full',
    OPENLUP_PUBLIC_ORIGIN: 'https://shop.example.test',
    OPENLUP_TRUSTED_PROXY: 'private-cidr',
    OPENLUP_OTP_SECRET: 'o'.repeat(32),
    OPENLUP_OAUTH_COOKIE_SECRET: 'c'.repeat(32),
    OPENLUP_QUOTE_ACCEPTANCE_KEY: 'q'.repeat(32),
    OPENLUP_CATALOGUE_PUBLICATION_PASSWORD: 'a'.repeat(64),
  }, false);
  assert.equal(resolved.port, 8080);
  assert.equal(resolved.configuration, 'supplements');
  assert.equal(resolved.databaseUrl, 'postgresql://app_rt:pw@db.example.test:5432/shop?sslmode=verify-full');
  assert.equal(resolved.rawPublicOrigin, 'https://shop.example.test');
  assert.equal(resolved.trustedProxy, 'private-cidr');
  assert.equal(resolved.otpSecret, 'o'.repeat(32));
  assert.equal(resolved.oauthCookieSecret, 'c'.repeat(32));
  assert.deepEqual(resolved.quoteAcceptanceKeyring, { current: 'q'.repeat(32) });

  // CLI --port overrides PORT
  const cliPort = parseHostArguments(['--port', '4325'], true, false);
  assert.equal(resolvePortableHostEnv(cliPort, ['--port', '4325'], { PORT: '99999' }, false).port, 4325);

  for (const badPort of ['0', '65536', 'abc', '08080', '-1']) {
    assert.throws(() => resolvePortableHostEnv(parsedDefault, [], { PORT: badPort }, false), /starter_port_invalid/);
  }
  assert.throws(
    () => resolvePortableHostEnv(parsedDefault, [], { DATABASE_URL: 'http://user:secretpw@host/db' }, false),
    (error: Error) => /starter_runtime_connection_required/.test(error.message) && !error.message.includes('secretpw'),
  );
  assert.throws(() => resolvePortableHostEnv(parsedDefault, [], { OPENLUP_OTP_SECRET: 'short' }, false), /starter_otp_secret_invalid/);
  assert.throws(() => resolvePortableHostEnv(parsedDefault, [], { OPENLUP_OAUTH_COOKIE_SECRET: 'short' }, false), /starter_oauth_cookie_secret_invalid/);
  assert.throws(() => readQuoteAcceptanceKeyringFromEnv({ OPENLUP_QUOTE_ACCEPTANCE_KEY: 'short' }), /starter_quote_acceptance_key_invalid/);
  assert.throws(() => readQuoteAcceptanceKeyringFromEnv({
    OPENLUP_QUOTE_ACCEPTANCE_KEY: 'q'.repeat(32),
    OPENLUP_QUOTE_ACCEPTANCE_KEYRING: JSON.stringify({ current: 'r'.repeat(32) }),
  }), /starter_quote_acceptance_key_invalid/);
  assert.deepEqual(
    readQuoteAcceptanceKeyringFromEnv({ OPENLUP_QUOTE_ACCEPTANCE_KEYRING: JSON.stringify({ current: 'a'.repeat(32), previous: 'b'.repeat(32) }) }),
    { current: 'a'.repeat(32), previous: 'b'.repeat(32) },
  );

  // OPENLUP_PUBLIC_ORIGIN enforces HTTPS on test_store even when allowInsecurePublicOrigin is true
  const testStoreConfig = { ...structuredClone(Object.values(configurations)[0]!), mode: 'test_store' as const, allowInsecurePublicOrigin: true };
  delete (testStoreConfig.legal as Record<string, unknown>).demoOnly;
  assert.throws(() => applyEnvPublicOrigin(testStoreConfig, 'http://shop.example.test'), /starter_public_origin_tls_required/);
  assert.equal(applyEnvPublicOrigin(testStoreConfig, 'https://shop.example.test/').publicOrigin, 'https://shop.example.test');

  // Persisted quote keyring in OPENLUP_DATA_DIR is race-safe under concurrent starts, 0600, rejects malformed JSON & symlinks
  assert.throws(() => parseQuoteAcceptanceKeyring('{bad'), (err: Error) => err.message === 'starter_quote_acceptance_key_invalid');
  await mkdir(resolve(root, '.context'), { recursive: true });
  const dataDir = await mkdtemp(resolve(root, '.context/keyring-dir-'));
  try {
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => resolvePersistedQuoteKeyring(dataDir, true)));
    const first = concurrent[0];
    assert.ok(first && first.current.length >= 32);
    for (const item of concurrent) assert.deepEqual(item, first);
    const second = await resolvePersistedQuoteKeyring(dataDir, true);
    assert.deepEqual(second, first);
    const fileMode = (await stat(resolve(dataDir, 'quote-acceptance-keyring.json'))).mode & 0o777;
    assert.equal(fileMode, 0o600);
    assert.deepEqual(await readdir(dataDir), ['quote-acceptance-keyring.json']);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
  const symlinkDir = await mkdtemp(resolve(root, '.context/keyring-link-'));
  try {
    const decoy = resolve(symlinkDir, 'decoy.json');
    await writeFile(decoy, JSON.stringify({ current: 'a'.repeat(32) }));
    await symlink(decoy, resolve(symlinkDir, 'quote-acceptance-keyring.json'));
    await assert.rejects(() => resolvePersistedQuoteKeyring(symlinkDir, true), /starter_quote_acceptance_key_invalid/);
  } finally { await rm(symlinkDir, { recursive: true, force: true }); }

  // parsePortableHostArguments applies DB/port guards with env DATABASE_URL & PORT before dispatch
  const dbEnv = { DATABASE_URL: 'postgresql://app_rt:pw@db.example.test:5432/shop?sslmode=require' };
  assert.throws(() => parsePortableHostArguments(['--public-origin', 'https://shop.example.test'], dbEnv, false), /starter_host_origin_options_database_forbidden/);
  assert.throws(() => parsePortableHostArguments(['--port', '0'], dbEnv, false), /starter_port_invalid/);
  assert.equal(parsePortableHostArguments(['--trusted-proxy', 'private-cidr'], dbEnv, false).portable.trustedProxy, 'private-cidr');
  assert.equal(parsePortableHostArguments(['--managed-cutover-file', '/private/cutover.json'], dbEnv, false).options.managedCutoverFile, '/private/cutover.json');
  assert.throws(() => parsePortableHostArguments(['--dev-origin', 'http://127.0.0.1:4321'], { PORT: '4321' }, false), /starter_dev_origin_invalid/);
  assert.equal(parsePortableHostArguments(['--dev-origin', 'http://127.0.0.1:4319'], { PORT: '8080' }, false).portable.port, 8080);
  assert.equal(parsePortableHostArguments([], { PORT: '80' }, false).portable.port, 80);
  assert.equal(parsePortableHostArguments([], { PORT: '443' }, false).portable.port, 443);
  assert.equal(parsePortableHostArguments(['--dev-origin', 'http://127.0.0.1:4319'], { PORT: '80' }, false).portable.port, 80);
  assert.throws(() => parsePortableHostArguments(['--dev-origin', 'http://127.0.0.1:80'], { PORT: '80' }, false), /starter_dev_origin_invalid/);

  // Role-name agnostic restricted runtime check (rejects superuser, bypassrls, createrole, createdb, replication, db owner)
  const restricted = { login: 'app_rt', role: 'app_rt', rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, is_db_owner: false };
  const fakeDb = (row: Record<string, unknown>) => ({ query: async () => ({ rows: [row] }) });
  assert.equal(await assertRestrictedRuntimeRole(fakeDb(restricted), {}), true);
  assert.equal(await assertRestrictedRuntimeRole(fakeDb(restricted), { OPENLUP_RUNTIME_ROLE: 'app_rt' }), true);
  assert.equal(await assertRestrictedRuntimeRole(fakeDb(restricted), { OPENLUP_RUNTIME_ROLE: 'other_rt' }), false);
  assert.equal(await assertRestrictedRuntimeRole(fakeDb(restricted), { OPENLUP_STARTER_RUNTIME_CREDENTIAL: '1' }), false);
  for (const override of [
    { login: 'postgres', role: 'postgres', rolsuper: true },
    { rolbypassrls: true }, { rolcreaterole: true }, { rolcreatedb: true }, { rolreplication: true }, { is_db_owner: true },
    { role: 'other' },
  ]) {
    assert.equal(await assertRestrictedRuntimeRole(fakeDb({ ...restricted, ...override }), {}), false, JSON.stringify(override));
  }
});

test('host refuses OPENLUP_DATA_DIR inside default static root and lifecycle validates empty role-mode and trusted-control-plane', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const directory = await fixture();
  try {
    await mkdir(resolve(directory, 'dist/sub'), { recursive: true });
    const exposed = await children.run(process.execPath, ['--experimental-strip-types', 'host/server.ts'], {
      cwd: directory, env: { PATH: env.PATH ?? '', OPENLUP_DATA_DIR: resolve(directory, 'dist/sub') },
    });
    assert.notEqual(exposed.status, 0);
    assert.match(exposed.stderr, /starter_host_credential_file_exposed/u);

    const linkPath = resolve(directory, 'data-link');
    await symlink(resolve(directory, 'dist'), linkPath);
    for (const badEnv of [
      { OPENLUP_DATA_DIR: linkPath },
      { OPENLUP_DATA_DIR: resolve(linkPath, 'nested/deep') },
      { OPENLUP_DATA_DIR: resolve(directory, 'dist'), OPENLUP_QUOTE_ACCEPTANCE_KEY: 'q'.repeat(32) },
    ]) {
      const refused = await children.run(process.execPath, ['--experimental-strip-types', 'host/server.ts'], {
        cwd: directory, env: { PATH: env.PATH ?? '', ...badEnv },
      });
      assert.notEqual(refused.status, 0, JSON.stringify(badEnv));
      assert.match(refused.stderr, /starter_host_credential_file_exposed/u, JSON.stringify(badEnv));
    }

    const badTrusted = await children.run(process.execPath, [
      'lifecycle.mjs', 'install', '--database-url', 'postgresql://m:pw@127.0.0.1:5432/db',
      '--runtime-login', 'rt', '--restore-login', 'rs', '--trusted-control-plane', ' , ',
    ], { cwd: directory, env: { PATH: env.PATH ?? '' } });
    assert.notEqual(badTrusted.status, 0);
    assert.match(badTrusted.stderr, /starter_external_install_roles_required/u);

    const emptyRoleMode = await children.run(process.execPath, [
      'lifecycle.mjs', 'install', '--database-url', 'postgresql://m:pw@127.0.0.1:5432/db?options=-c%20search_path=public',
      '--runtime-login', 'rt', '--restore-login', 'rs',
    ], { cwd: directory, env: { PATH: env.PATH ?? '', OPENLUP_INSTALL_ROLE_MODE: '' } });
    assert.notEqual(emptyRoleMode.status, 0);
    assert.match(emptyRoleMode.stderr, /starter_external_database_url_invalid/u);

    for (const cliArgs of [
      ['lifecycle.mjs', 'backup', '--database-url', 'postgresql://m:pw@127.0.0.1:5432/db?options=-c%20search_path=public'],
      ['lifecycle.mjs', 'backup', '--database-url', 'postgresql://m:%ZZ@127.0.0.1:5432/db'],
      ['lifecycle.mjs', 'restore', 'missing.tar', '--database-url', 'http://bad.example.test/db'],
      ['lifecycle.mjs', 'jobs', 'status', '--database-url', 'postgresql://m:pw@127.0.0.1:5432/db?options=-c%20search_path=public'],
    ]) {
      const badUrl = await children.run(process.execPath, cliArgs, { cwd: directory, env: { PATH: env.PATH ?? '' } });
      assert.notEqual(badUrl.status, 0, cliArgs.join(' '));
      assert.match(badUrl.stderr, /starter_external_database_url_invalid/u, cliArgs.join(' '));
    }

    // DATABASE_URL env fallback works even when other external flags (--data-dir/--out/--fence-webhooks) are supplied.
    for (const cliArgs of [
      ['lifecycle.mjs', 'backup', '--data-dir', resolve(directory, '.context'), '--out', resolve(directory, '.context/out.tar')],
      ['lifecycle.mjs', 'restore', 'missing.tar', '--fence-webhooks'],
    ]) {
      const envFallback = await children.run(process.execPath, cliArgs, {
        cwd: directory,
        env: { PATH: env.PATH ?? '', DATABASE_URL: 'postgresql://m:pw@127.0.0.1:5432/db?options=-c%20search_path=public' },
      });
      assert.notEqual(envFallback.status, 0, cliArgs.join(' '));
      assert.match(envFallback.stderr, /starter_external_database_url_invalid/u, cliArgs.join(' '));
    }

    // Missing pg_dump/pg_restore/psql fails closed pre-write with starter_backup_tools_missing (and never leaks ?password=).
    for (const cliArgs of [
      ['lifecycle.mjs', 'backup', '--database-url', 'postgresql://m@127.0.0.1:5432/db?password=leak-sentinel-pw'],
      ['lifecycle.mjs', 'restore', 'missing.tar', '--database-url', 'postgresql://m@127.0.0.1:5432/db?password=leak-sentinel-pw'],
    ]) {
      const noPgTools = await children.run(process.execPath, cliArgs, { cwd: directory, env: { PATH: '/nonexistent-pg-bin' } });
      assert.notEqual(noPgTools.status, 0, cliArgs.join(' '));
      assert.match(noPgTools.stderr, /starter_backup_tools_missing/u, cliArgs.join(' '));
      assert.doesNotMatch(noPgTools.stderr, /leak-sentinel-pw/u, cliArgs.join(' '));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('webhook recovery-hold fence refuses paymentWebhook and providerWebhookRoutes with 503 Retry-After and fails closed', async () => {
  const { admitStoreWebhook } = await import('../host/job-admission.ts');
  const fakeDb = (valueText?: string, fail = false) => ({
    query: async () => {
      if (fail) throw new Error('db_down');
      return { rows: valueText === undefined ? [] : [{ value_text: valueText }] };
    },
  });
  const baseHold = { backupAt: '2020-01-01T00:00:00.000Z', heldAt: '2020-01-02T00:00:00.000Z', paused: {} };
  assert.deepEqual(await admitStoreWebhook(fakeDb(undefined)), { admitted: true });
  assert.deepEqual(await admitStoreWebhook(fakeDb(JSON.stringify({ ...baseHold, reason: 'restored' }))), { admitted: true });
  assert.equal((await admitStoreWebhook(fakeDb(JSON.stringify({ ...baseHold, reason: 'transfer' })))).admitted, false);
  assert.equal((await admitStoreWebhook(fakeDb(JSON.stringify({ ...baseHold, reason: 'restored', fenceWebhooks: true })))).admitted, false);
  assert.equal((await admitStoreWebhook(fakeDb('{corrupt'))).admitted, false);
  assert.equal((await admitStoreWebhook(fakeDb(undefined, true))).admitted, false);

  let mode: 'admit' | 'held' | 'throw' = 'held';
  let paymentHits = 0, customHits = 0;
  const base = pendingBindings();
  const bindings = {
    ...base,
    admitWebhook: async () => {
      if (mode === 'throw') throw new Error('pool_unavailable');
      return mode === 'admit' ? { admitted: true as const }
        : { admitted: false as const, code: 'starter_jobs_held', observed: 'held', fix: 'release' };
    },
    paymentWebhook: {
      path: '/api/webhooks/card',
      receive: async () => { paymentHits++; return { status: 200, data: { ok: true, kind: 'payment' } }; },
    },
  };
  const baseConfig = structuredClone(Object.values(configurations)[0]!);
  const server = createApplication(bindings, baseConfig, 0, undefined, {
    storeOperations: [],
    providerWebhookRoutes: [{ path: '/api/webhooks/custom', handle: async () => { customHits++; return { status: 200, body: { ok: true, kind: 'custom' } }; } }],
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const postWebhook = (path: string) => new Promise<{ status: number; headers: string; body: string }>((done, fail) => {
    const socket = connect({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    socket.on('connect', () => {
      socket.end(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
    });
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', fail);
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const [headers = '', body = ''] = text.split('\r\n\r\n');
      done({ status: Number(headers.split(' ')[1]), headers, body });
    });
  });
  try {
    for (const currentMode of ['held', 'throw'] as const) {
      mode = currentMode;
      for (const path of ['/api/webhooks/card', '/api/webhooks/custom']) {
        const res = await postWebhook(path);
        assert.equal(res.status, 503, `${currentMode} ${path}`);
        assert.match(res.headers, /\r\nRetry-After: 60\r\n/iu, `${currentMode} ${path}`);
        assert.deepEqual(JSON.parse(res.body), { ok: false, code: 'starter_jobs_held' });
      }
    }
    assert.deepEqual([paymentHits, customHits], [0, 0]);
    const getRefused = await rawHttp(port, 'GET', '/api/webhooks/card', [`Host: 127.0.0.1:${port}`]);
    assert.equal(getRefused.status, 405);

    mode = 'admit';
    for (const path of ['/api/webhooks/card', '/api/webhooks/custom']) {
      const res = await postWebhook(path);
      assert.equal(res.status, 200, path);
    }
    assert.deepEqual([paymentHits, customHits], [1, 1]);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
});

test('installationFailure surfaces allowlisted qualified-admin and PG/TLS diagnostics without leaking raw text or URLs', async () => {
  const { installationFailure } = await import('../installation/refusals.ts');
  const secretLeak = 'postgresql://secret_user:top-secret-pw@db.example.test:5432/prod';

  const profileRefusal = installationFailure(new Error(`qualified-admin PostgreSQL refused: unexpected_control_plane_roles: ${secretLeak}`));
  assert.equal(profileRefusal.code, 'starter_installation_failed');
  assert.equal(profileRefusal.path, '/database');
  assert.match(profileRefusal.observed, /\bunexpected_control_plane_roles\b/u);
  assert.match(profileRefusal.fix, /--target render/u);
  assert.match(profileRefusal.fix, /OPENLUP_BOOTSTRAP_ROLE/u);
  assert.match(profileRefusal.fix, /--trusted-control-plane/u);
  assert.equal(profileRefusal.observed.includes(secretLeak), false);
  assert.equal(profileRefusal.fix.includes(secretLeak), false);

  const roleRefusal = installationFailure(new Error(`qualified PostgreSQL installation refused: restore_login_unexpected_membership: ${secretLeak}`));
  assert.match(roleRefusal.observed, /\brestore_login_unexpected_membership\b/u);
  assert.match(roleRefusal.fix, /deployment guide/u);
  assert.equal(roleRefusal.observed.includes(secretLeak), false);

  const periodDelimited = installationFailure(new Error(`qualified PostgreSQL installation refused: checkout_owner_predecessor_unverified. ${secretLeak}`));
  assert.match(periodDelimited.observed, /\bcheckout_owner_predecessor_unverified\b/u);
  assert.match(periodDelimited.fix, /deployment guide/u);
  assert.equal(periodDelimited.observed.includes(secretLeak), false);

  const realProfileCode = installationFailure(new Error('qualified-admin PostgreSQL refused: control_plane_root_undeclared'));
  assert.match(realProfileCode.observed, /\bcontrol_plane_root_undeclared\b/u);
  assert.match(realProfileCode.fix, /--target render/u);

  const realRoleCode = installationFailure(new Error('qualified-admin PostgreSQL refused: admin_role_flags_differ'));
  assert.match(realRoleCode.observed, /\badmin_role_flags_differ\b/u);
  assert.match(realRoleCode.fix, /deployment guide/u);

  const publicSchemaOwner = installationFailure(new Error(`qualified-admin PostgreSQL refused: public_schema_owner_required: ${secretLeak}`));
  assert.equal(publicSchemaOwner.code, 'starter_installation_failed');
  assert.equal(publicSchemaOwner.path, '/database');
  assert.match(publicSchemaOwner.observed, /\bpublic_schema_owner_required\b/u);
  assert.match(publicSchemaOwner.fix, /ALTER SCHEMA public OWNER TO pg_database_owner;/u);
  assert.match(publicSchemaOwner.recheck, /\.\/lifecycle install/u);
  assert.equal(publicSchemaOwner.observed.includes(secretLeak), false);

  const wrappedPerm = installationFailure(new Error(
    `platform migration db/platform/migrations/qa_00000000000000_platform_baseline.sql failed: permission denied for schema public ${secretLeak}`,
    { cause: Object.assign(new Error('permission denied for schema public'), { code: '42501' }) },
  ));
  assert.equal(wrappedPerm.code, 'starter_installation_failed');
  assert.equal(wrappedPerm.path, '/database');
  assert.equal(wrappedPerm.observed, 'The installer login lacked required PostgreSQL privileges (42501).');
  assert.match(wrappedPerm.recheck, /\.\/lifecycle install/u);
  assert.equal(wrappedPerm.observed.includes(secretLeak), false);

  const genericQualified = installationFailure(new Error('qualified-admin PostgreSQL refused: invalid_selection'));
  assert.match(genericQualified.observed, /\binvalid_selection\b/u);
  assert.match(genericQualified.fix, /qualified-admin/u);

  const tlsDirect = installationFailure(Object.assign(new Error(`TLS failed for ${secretLeak}`), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }));
  assert.match(tlsDirect.observed, /SELF_SIGNED_CERT_IN_CHAIN/u);
  assert.match(tlsDirect.fix, /\?uselibpqcompat=true&sslmode=require/u);
  assert.equal(tlsDirect.observed.includes(secretLeak), false);

  const tlsCause = installationFailure(new Error(`wrapped ${secretLeak}`, { cause: Object.assign(new Error('cert'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) }));
  assert.match(tlsCause.observed, /DEPTH_ZERO_SELF_SIGNED_CERT/u);
  assert.equal(tlsCause.observed.includes(secretLeak), false);

  for (const [code, pattern] of [
    ['ECONNREFUSED', /could not be reached \(ECONNREFUSED\)/u],
    ['28P01', /rejected the installer credentials \(28P01\)/u],
    ['3D000', /does not exist \(3D000\)/u],
    ['42501', /lacked required PostgreSQL privileges \(42501\)/u],
  ] as const) {
    const res = installationFailure(Object.assign(new Error(`details ${secretLeak}`), { code }));
    assert.match(res.observed, pattern, code);
    assert.equal(res.observed.includes(secretLeak), false, code);
  }

  const fallback = installationFailure(new Error(`opaque failure ${secretLeak}`));
  assert.equal(fallback.observed, 'The demonstration installation did not complete.');
  assert.equal(fallback.observed.includes(secretLeak), false);
});

test('parseExternalDbUrl normalizes uselibpqcompat and sslmode=no-verify for libpq while preserving connectionString', async () => {
  const { parseExternalDbUrl } = await import(new URL('../lifecycle-backup.mjs', import.meta.url).href) as {
    parseExternalDbUrl(raw: string): { connectionString: string; safeUrl: string; database: string; pgEnv: Record<string, string> };
  };

  const renderUrl = 'postgresql://openlup:pw123@dpg-example-a:5432/store?uselibpqcompat=true&sslmode=require&connect_timeout=5';
  const parsedRender = parseExternalDbUrl(renderUrl);
  assert.equal(parsedRender.connectionString, renderUrl);
  assert.equal(parsedRender.safeUrl, 'postgresql://openlup@dpg-example-a:5432/store?connect_timeout=5&sslmode=require');
  assert.equal(parsedRender.pgEnv.PGPASSWORD, 'pw123');

  const noVerifyUrl = 'postgresql://openlup:pw123@dpg-example-a:5432/store?SSLMODE=NO-VERIFY&USELIBPQCOMPAT=TRUE';
  const parsedNoVerify = parseExternalDbUrl(noVerifyUrl);
  assert.equal(parsedNoVerify.connectionString, noVerifyUrl);
  assert.equal(parsedNoVerify.safeUrl, 'postgresql://openlup@dpg-example-a:5432/store?sslmode=require');

  const verifyFullUrl = 'postgresql://openlup@dpg-example-a:5432/store?sslmode=verify-full&password=qpw';
  const parsedVerifyFull = parseExternalDbUrl(verifyFullUrl);
  assert.equal(parsedVerifyFull.connectionString, verifyFullUrl);
  assert.equal(parsedVerifyFull.safeUrl, 'postgresql://openlup@dpg-example-a:5432/store?sslmode=verify-full');
  assert.equal(parsedVerifyFull.pgEnv.PGPASSWORD, 'qpw');

  const duplicateSslMode = 'postgresql://openlup:pw123@dpg-example-a:5432/store?sslmode=no-verify&sslmode=verify-full';
  const parsedDuplicate = parseExternalDbUrl(duplicateSslMode);
  assert.equal(parsedDuplicate.connectionString, duplicateSslMode);
  assert.equal(parsedDuplicate.safeUrl, 'postgresql://openlup@dpg-example-a:5432/store?sslmode=verify-full');
});

test('filterRestoreSql preserves dollar-quoted function bodies and filters absent-role ACLs and default privileges', async () => {
  const { filterRestoreSql } = await import(new URL('../lifecycle-backup.mjs', import.meta.url).href) as {
    filterRestoreSql(
      source: AsyncIterable<Buffer>,
      existingRoles: ReadonlySet<string>,
      facts: { is_superuser: boolean; login_role: string },
    ): AsyncIterable<string>;
  };
  const runFilter = async (sql: string, existingRoles: readonly string[], facts: { is_superuser: boolean; login_role: string }) => {
    const chunks: string[] = [];
    for await (const out of filterRestoreSql((async function* () { yield Buffer.from(sql, 'utf8'); })(), new Set(existingRoles), facts)) {
      chunks.push(out);
    }
    return chunks.join('');
  };

  const sample = [
    '-- comment with $$ should not open a dollar quote',
    "SELECT '$$', E'\\'' || '$$', $1, $2;",
    'SELECT 1 /* $$ */;',
    'ALTER TABLE public.after_block_comment OWNER TO missing_source_role;',
    'CREATE TABLE public.price$usd$v1 (id integer);',
    'ALTER TABLE public.price$usd$v1 OWNER TO missing_source_role;',
    'CREATE TABLE public."col$tag$" (id integer);',
    "COMMENT ON TABLE public.t IS 'Price note:",
    "$$ USD';",
    "COMMENT ON TABLE public.t IS 'line 1",
    'GRANT ALL ON TABLE public.t TO missing_source_role;',
    "line 3';",
    'CREATE FUNCTION public.body_one() RETURNS void LANGUAGE plpgsql AS $$',
    'BEGIN',
    'GRANT EXECUTE ON FUNCTION public.fn() TO missing_source_role;',
    'REVOKE ALL ON TABLE public.t FROM missing_source_role;',
    'ALTER TABLE public.t OWNER TO missing_source_role;',
    'ALTER DEFAULT PRIVILEGES FOR ROLE missing_source_role GRANT SELECT ON TABLES TO missing_source_role;',
    'COPY public.t FROM stdin;',
    'END;',
    '$$;',
    'CREATE FUNCTION public.body_two() RETURNS void LANGUAGE plpgsql AS $_$',
    'GRANT ALL ON FUNCTION public.fn() TO missing_source_role;',
    '$_$;',
    'ALTER TABLE public.t OWNER TO missing_source_role;',
    'ALTER TABLE public.t OWNER TO platform_acquisition_owner;',
    'GRANT ALL ON FUNCTION public.client_import_retained_row() TO missing_source_role;',
    'REVOKE ALL ON FUNCTION public.client_import_retained_row() FROM PUBLIC;',
    'GRANT EXECUTE ON FUNCTION public.client_import_retained_row() TO service_role;',
    'ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO missing_source_role;',
    'ALTER DEFAULT PRIVILEGES FOR ROLE missing_source_role GRANT SELECT ON TABLES TO service_role;',
    'ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO service_role;',
    '',
  ].join('\n');

  const nonSuperOut = await runFilter(sample, ['postgres', 'service_role', 'platform_acquisition_owner', 'target_migrator'], {
    is_superuser: false,
    login_role: 'target_migrator',
  });
  // Block comments with $$ and unquoted $ inside identifiers do not open dollar-quotes, so subsequent OWNER lines filter cleanly.
  assert.doesNotMatch(nonSuperOut, /^ALTER TABLE public\.after_block_comment OWNER TO missing_source_role;$/mu);
  assert.doesNotMatch(nonSuperOut, /^ALTER TABLE public\.price\$usd\$v1 OWNER TO missing_source_role;$/mu);
  // Multi-line single-quoted literals preserve internal $$ and unindented GRANT lines without corrupting subsequent dollar-quote tracking.
  assert.match(nonSuperOut, /COMMENT ON TABLE public\.t IS 'Price note:\n\$\$ USD';/u);
  assert.match(nonSuperOut, /COMMENT ON TABLE public\.t IS 'line 1\nGRANT ALL ON TABLE public\.t TO missing_source_role;\nline 3';/u);
  // Unindented statements inside $$ and $_$ function bodies pass through completely untouched.
  assert.match(nonSuperOut, /BEGIN\nGRANT EXECUTE ON FUNCTION public\.fn\(\) TO missing_source_role;\nREVOKE ALL ON TABLE public\.t FROM missing_source_role;\nALTER TABLE public\.t OWNER TO missing_source_role;\nALTER DEFAULT PRIVILEGES FOR ROLE missing_source_role GRANT SELECT ON TABLES TO missing_source_role;\nCOPY public\.t FROM stdin;\nEND;\n\$\$;/u);
  assert.match(nonSuperOut, /AS \$_\$\nGRANT ALL ON FUNCTION public\.fn\(\) TO missing_source_role;\n\$_\$;/u);
  // Outside dollar-quoted bodies: preserved owner, PUBLIC, and existing roles stay; absent roles and non-owned FOR ROLE default ACLs are filtered.
  assert.match(nonSuperOut, /^ALTER TABLE public\.t OWNER TO platform_acquisition_owner;$/mu);
  assert.match(nonSuperOut, /^REVOKE ALL ON FUNCTION public\.client_import_retained_row\(\) FROM PUBLIC;$/mu);
  assert.match(nonSuperOut, /^GRANT EXECUTE ON FUNCTION public\.client_import_retained_row\(\) TO service_role;$/mu);
  assert.doesNotMatch(nonSuperOut, /^ALTER TABLE public\.t OWNER TO missing_source_role;\nALTER TABLE public\.t OWNER TO platform_acquisition_owner;$/mu);
  assert.doesNotMatch(nonSuperOut, /^GRANT ALL ON FUNCTION public\.client_import_retained_row\(\) TO missing_source_role;$/mu);
  assert.doesNotMatch(nonSuperOut, /^ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO missing_source_role;$/mu);
  assert.doesNotMatch(nonSuperOut, /^ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO service_role;$/mu);

  // Superuser restore still filters ALTER DEFAULT PRIVILEGES FOR ROLE <missing_source_role> while keeping existing FOR ROLE + grantee.
  const superOut = await runFilter(sample, ['postgres', 'service_role', 'platform_acquisition_owner'], {
    is_superuser: true,
    login_role: 'postgres',
  });
  assert.doesNotMatch(superOut, /^ALTER DEFAULT PRIVILEGES FOR ROLE missing_source_role GRANT SELECT ON TABLES TO service_role;\nALTER DEFAULT PRIVILEGES FOR ROLE postgres/mu);
  assert.doesNotMatch(superOut, /^ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO missing_source_role;$/mu);
  assert.match(superOut, /^ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO service_role;$/mu);
});

test('lifecycle install --target and restore --runtime-role validate arguments before connecting', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const directory = await fixture();
  try {
    const badTarget = await children.run(process.execPath, [
      'lifecycle.mjs', 'install', '--database-url', 'postgresql://m:pw@127.0.0.1:5432/db',
      '--target', 'invalid', '--runtime-login', 'rt', '--restore-login', 'rs',
    ], { cwd: directory, env: { PATH: env.PATH ?? '' } });
    assert.notEqual(badTarget.status, 0);
    assert.match(badTarget.stderr, /starter_external_install_target_invalid/u);

    for (const [targetName, extraArgs] of [
      ['render', []], ['render', ['--bootstrap-login', 'postgres']],
      ['rds', []], ['rds', ['--bootstrap-login', 'rdsadmin']],
    ] as const) {
      const noBootstrap = await children.run(process.execPath, [
        'lifecycle.mjs', 'install', '--database-url', 'postgresql://m:pw@127.0.0.1:5432/db',
        '--target', targetName, '--runtime-login', 'rt', '--restore-login', 'rs', ...extraArgs,
      ], { cwd: directory, env: { PATH: env.PATH ?? '' } });
      assert.notEqual(noBootstrap.status, 0, `${targetName} ${extraArgs.join(' ')}`);
      assert.match(noBootstrap.stderr, /starter_external_install_roles_required/u, `${targetName} ${extraArgs.join(' ')}`);
    }

    // Env-only OPENLUP_INSTALL_TARGET enters external installation (never falling through to Compose).
    const envOnlyTarget = await children.run(process.execPath, [
      'lifecycle.mjs', 'install',
    ], { cwd: directory, env: { PATH: env.PATH ?? '', OPENLUP_INSTALL_TARGET: 'render' } });
    assert.notEqual(envOnlyTarget.status, 0);
    assert.match(envOnlyTarget.stderr, /starter_external_database_url_invalid/u);

    for (const badRole of ['pg_monitor', 'service_role', 'PUBLIC', 'bad-role!']) {
      const badRuntime = await children.run(process.execPath, [
        'lifecycle.mjs', 'restore', 'missing.tar', '--database-url', 'postgresql://m:pw@127.0.0.1:5432/db',
        '--runtime-role', badRole,
      ], { cwd: directory, env: { PATH: env.PATH ?? '' } });
      assert.notEqual(badRuntime.status, 0, badRole);
      assert.match(badRuntime.stderr, /starter_argument_unknown/u, badRole);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
