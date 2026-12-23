import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { pendingBindings } from '../host/bindings.ts';
import { canonicalAddress, trustedProxyRequester } from '../host/requester.ts';
import { createApplication } from '../host/server.ts';
import { parseHostArguments } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const request = (remoteAddress: string | undefined, ...forwarded: string[]) =>
  ({ socket: { remoteAddress }, rawHeaders: forwarded.flatMap(value => ['X-Forwarded-For', value]) }) as unknown as IncomingMessage;

test('one address has one written form', () => {
  for (const [text, expected] of [['203.0.113.7', '203.0.113.7'], ['::ffff:203.0.113.7', '203.0.113.7'], ['::FFFF:203.0.113.7', '203.0.113.7'],
    ['2001:DB8:0:0::1', '2001:db8::1'], ['', undefined], ['203.0.113.7:80', undefined], ['203.0.113', undefined],
    ['fe80::1%eth0', undefined], ['example.test', undefined]] as const) assert.equal(canonicalAddress(text), expected, text);
});

test('only the trusted proxy names the buyer, with exactly one address', () => {
  const key = trustedProxyRequester('172.30.0.2');
  for (const peer of ['172.30.0.2', '::ffff:172.30.0.2']) {
    assert.equal(key(request(peer, '203.0.113.7')), digest('203.0.113.7'));
    assert.equal(key(request(peer, ' 2001:DB8::0001 ')), digest('2001:db8::1'));
    // No address, several, a forged list or no address at all names nobody.
    for (const wrong of [[], [''], ['203.0.113.7, 198.51.100.1'], ['203.0.113.7', '198.51.100.1'], ['unknown'], ['203.0.113.7:4711']])
      assert.equal(key(request(peer, ...wrong)), undefined, JSON.stringify(wrong));
  }
  // The header of another peer has no effect.
  assert.equal(key(request('198.51.100.9', '203.0.113.7')), digest('198.51.100.9'));
  assert.equal(key(request(undefined, '203.0.113.7')), undefined);
});

test('the trusted proxy is one IP address of a host with a database', () => {
  const database = ['--database-url-file', 'unused'];
  for (const address of ['172.30.0.2', '::1', 'fd00::2', '::ffff:172.30.0.2'])
    assert.equal(parseHostArguments([...database, '--trusted-proxy', address]).trustedProxy, address);
  for (const wrong of ['proxy', '172.30.0', '172.30.0.0/16', '172.30.0.2:80', '172.30.0.300', '*', '1', 'proxy9', '[::1]', '::\t1', '::1\n', 'fe80::1%eth0', '172.30.0.2,172.30.0.3'])
    assert.throws(() => parseHostArguments([...database, '--trusted-proxy', wrong]), /starter_trusted_proxy_invalid/u, wrong);
  assert.throws(() => parseHostArguments(['--trusted-proxy', '172.30.0.2']), /starter_trusted_proxy_invalid/u);
  assert.throws(() => parseHostArguments(['--data-mode', 'fixture', '--trusted-proxy', '172.30.0.2']), /starter_trusted_proxy_invalid/u);
  assert.throws(() => parseHostArguments([...database, '--trusted-proxy', '172.30.0.2'], false), /starter_argument_unknown/u);
});

test('behind the proxy the sign-in limit of one buyer does not stop another', async () => {
  const bindings = pendingBindings();
  bindings.requesterKey = trustedProxyRequester('127.0.0.1');
  bindings.authHandlers = { customerOtp: { requestCode: async () => {}, verifyCode: async () => ({ ok: false, reason: 'invalid' }) } as never };
  const store = Object.values(configurations)[0]!;
  const server = createApplication(bindings, { ...store, purchase: { ...store.purchase, responseFloorMs: 0 } }, 0).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    let count = 0;
    const ask = async (client: string) => (await fetch(`${base}/api/auth/customer/otp/request`, { method: 'POST',
      headers: { Origin: base, 'X-Starter-Request': '1', 'Content-Type': 'application/json', 'X-Forwarded-For': client },
      body: JSON.stringify({ email: `buyer-${count++}@example.test` }) })).status;
    for (let attempt = 0; attempt < 20; attempt++) assert.equal(await ask('203.0.113.7'), 202);
    assert.equal(await ask('203.0.113.7'), 429);
    assert.equal(await ask('203.0.113.8'), 202);
  } finally { server.close(); }
});
