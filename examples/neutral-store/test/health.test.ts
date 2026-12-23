import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { pendingBindings } from '../host/bindings.ts';
import { databaseHealth } from '../host/health.ts';
import { createApplication } from '../host/server.ts';
import { configurations } from '../owned/store.config.ts';

const message = (type: string, body = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type); head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const ready = message('Z', Buffer.from('I'));

/** Answers the PostgreSQL protocol up to the chosen step, then says nothing more. */
async function database(t: { after(callback: () => void): void }) {
  const state = { mode: 'answers' as 'answers' | 'silent' | 'no answer to the query' | 'never closes', opened: 0, open: new Set<Socket>(), most: 0 };
  const server = createServer({ allowHalfOpen: true }, socket => {
    state.opened++; state.open.add(socket); state.most = Math.max(state.most, state.open.size);
    socket.on('error', () => {});
    socket.on('close', () => state.open.delete(socket));
    socket.on('end', () => { if (state.mode !== 'never closes') socket.end(); });
    if (state.mode === 'silent') { socket.resume(); return; }
    socket.once('data', () => {
      socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]));
      socket.on('data', bytes => {
        if (bytes[0] === 0x58) { if (state.mode !== 'never closes') socket.end(); }
        else if (state.mode !== 'no answer to the query') socket.write(Buffer.concat([message('C', Buffer.from('SELECT 1\0')), ready]));
      });
    });
  }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); for (const socket of state.open) socket.destroy(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { state, url: `postgresql://starter_runtime@127.0.0.1:${address.port}/neutral_store?sslmode=disable` };
}

test('a hanging database is unhealthy within the limit, and healthy again without a restart', { timeout: 30_000 }, async t => {
  const { state, url } = await database(t);
  const health = databaseHealth(url, 300);
  assert.equal(await health(), true);
  for (const mode of ['silent', 'no answer to the query'] as const) {
    state.mode = mode;
    const started = performance.now();
    for (let probe = 0; probe < 3; probe++) assert.equal(await health(), false, mode);
    assert.ok(performance.now() - started < 3000, mode);
    state.mode = 'answers';
    assert.equal(await health(), true, `after ${mode}`);
  }
  assert.ok(state.most <= 2, `hanging probes added up: ${state.most} connections at once`);
});

test('a database that answers is healthy although it never confirms the goodbye', async t => {
  const { state, url } = await database(t);
  state.mode = 'never closes';
  const health = databaseHealth(url, 300);
  for (let probe = 0; probe < 3; probe++) assert.equal(await health(), true);
  assert.equal(state.opened, 3);
});

test('callers at the same time share one probe', async t => {
  const { state, url } = await database(t);
  const health = databaseHealth(url);
  assert.deepEqual(new Set(await Promise.all(Array.from({ length: 50 }, () => health()))), new Set([true]));
  assert.equal(state.opened, 1);
});

test('a stopped database is unhealthy', async () => {
  assert.equal(await databaseHealth('postgresql://starter_runtime@127.0.0.1:1/neutral_store')(), false);
});

test('the health path answers without a sign-in and says nothing else', async t => {
  const answer = async (health?: () => Promise<boolean>, init: RequestInit = {}) => {
    const bindings = pendingBindings();
    if (health) bindings.health = health;
    const server = createApplication(bindings, Object.values(configurations)[0]!, 0).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`, init);
    return [response.status, await response.text()];
  };
  assert.deepEqual(await answer(async () => true), [200, '{"ok":true}']);
  assert.deepEqual(await answer(async () => true, { method: 'HEAD' }), [200, '']);
  assert.deepEqual(await answer(async () => false, { method: 'HEAD' }), [503, '']);
  assert.deepEqual(await answer(async () => false), [503, '{"ok":false}']);
  assert.deepEqual(await answer(), [503, '{"ok":false}'], 'a host without a database');
  assert.equal((await answer(async () => true, { method: 'POST' }))[0], 405);
});
