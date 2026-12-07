import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { createServer, connect } from 'node:net';
import { configurations } from '../owned/store.config.ts';
import { childScope, childTestTimeoutMs, type ChildScope } from './child-signal.ts';

const root = new URL('../', import.meta.url).pathname;
async function fixture(origin?: unknown, insecure?: boolean) {
  await mkdir(resolve(root, '.context'), { recursive: true });
  const directory = await mkdtemp(resolve(root, '.context/origin-'));
  for (const path of ['host', 'shared', 'owned', 'installation', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs'])
    await cp(resolve(root, path), resolve(directory, path), { recursive: true });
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
