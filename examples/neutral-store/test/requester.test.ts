import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { pendingBindings, requesterKeyFor } from '../host/bindings.ts';
import { canonicalAddress, containerTrustedProxy, hostRequesterKey, parseTrustedProxy, PRIVATE_CIDR_PRESET } from '../host/requester.ts';
import { createApplication } from '../host/server.ts';
import { parseHostArguments } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const request = (remoteAddress: string | undefined, forwarded?: string | string[]) =>
  ({ socket: { remoteAddress }, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } }) as unknown as IncomingMessage;
const proxy = '172.30.0.1';
const keyed = (lines: string[] = []) => hostRequesterKey(proxy, undefined, line => { lines.push(line); })!;

test('one address has one written form', () => {
  for (const [text, expected] of [['203.0.113.7', '203.0.113.7'], ['::ffff:203.0.113.7', '203.0.113.7'], ['::FFFF:CB00:7107', '203.0.113.7'],
    ['0:0:0:0:0:ffff:cb00:7107', '203.0.113.7'], ['::ffff:0:0', '0.0.0.0'], ['::cb00:7107', '::cb00:7107'], ['2001:DB8:0:0::1', '2001:db8::1'],
    ['', undefined], ['203.0.113.7:80', undefined], ['[2001:db8::1]', undefined], ['fe80::1%eth0', undefined], ['example.test', undefined]] as const)
    assert.equal(canonicalAddress(text), expected, text);
});

test('without a trusted proxy the host keeps its own key and ignores the header', () => {
  assert.equal(hostRequesterKey(undefined, undefined), undefined);
  assert.equal(requesterKeyFor(request('::FFFF:127.0.0.1', '203.0.113.7')), digest('127.0.0.1'));
  assert.equal(requesterKeyFor(request('2001:DB8::1', '203.0.113.7')), digest('2001:db8:0:0::/64'));
});

test('only the trusted proxy names a buyer, and only its last address counts', () => {
  const key = keyed();
  const buyer = digest('203.0.113.7');
  for (const forwarded of ['203.0.113.7', ' 203.0.113.7 ', '198.51.100.1, 203.0.113.7', 'forged, 203.0.113.8,203.0.113.7', ', 203.0.113.7',
    '::ffff:203.0.113.7', ['198.51.100.1', '203.0.113.7']]) {
    assert.equal(key(request(proxy, forwarded)), buyer, String(forwarded));
    assert.equal(key(request(`::ffff:${proxy}`, forwarded)), buyer, String(forwarded));
  }
  assert.notEqual(key(request(proxy, '203.0.113.8')), buyer);
  // Any other peer keeps the key that it has without the option.
  for (const peer of ['172.30.0.2', '::ffff:172.30.0.2', '2001:db8::1']) assert.equal(key(request(peer, '203.0.113.7')), requesterKeyFor(request(peer)));
  assert.equal(key(request(undefined, '203.0.113.7')), undefined);
});

test('an IPv6 buyer counts per /64 network', () => {
  const key = keyed();
  const network = key(request(proxy, '2001:db8:1:2::1'));
  for (const same of ['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:DB8:1:2:0:0:0:9', '2001:0db8:0001:0002::']) assert.equal(key(request(proxy, same)), network, same);
  for (const other of ['2001:db8:1:3::1', '2001:db8:1::1', '::1', '2001:db8:1:2']) assert.notEqual(key(request(proxy, other)), network, other);
  assert.equal(key(request(proxy, '2001:db8::1')), key(request(proxy, '2001:db8:0:0:5::')));
});

test('a proxy that names no address keeps its own shared key and says so once', () => {
  const lines: string[] = [], key = keyed(lines);
  for (const forwarded of [undefined, '', '203.0.113.7,', '203.0.113.7, unknown', '203.0.113.7:443', ['203.0.113.7', '']])
    assert.equal(key(request(proxy, forwarded)), requesterKeyFor(request(proxy)), String(forwarded));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^OPENLUP_W_STARTER_FORWARDED_ADDRESS_MISSING: .+ Fix: .*X-Forwarded-For.*\n$/u);
  assert.doesNotMatch(lines[0]!, /\d+\.\d+/u);
});

test('invalid trusted proxies fail closed, and trusted proxies require a database without a second rule', () => {
  for (const wrong of ['', '10.0.0.1,', ',10.0.0.1', '10.0.0.1,,10.0.0.2', '10.0.0.0/0', '10.0.0.0/33', '10.0.0.0/08', '10.0.0.0/-1',
    '10.0.0.0/', '10.0.0.0/8/16', 'fd00::/0', 'fd00::/129', '::ffff:10.0.0.0/104', '::ffff:10.0.0.0/8', '*', 'gateway', 'proxy.example.test', '010.0.0.1'])
    assert.throws(() => hostRequesterKey(wrong, undefined), /^Error: starter_trusted_proxy_invalid\n[\s\S]*Fix: /u, wrong);
  assert.throws(() => hostRequesterKey(proxy, () => undefined), /^Error: starter_trusted_proxy_conflict\n[\s\S]*Fix: /u);
  assert.throws(() => hostRequesterKey(undefined, 'peer'), /OPENLUP_E_STARTER_REQUESTER_KEY_INVALID/u);
  assert.equal(hostRequesterKey(undefined, () => digest('own'))!(request(proxy)), digest('own'));
  assert.equal(parseHostArguments(['--database-url-file', 'url', '--trusted-proxy', proxy]).trustedProxy, proxy);
  for (const args of [['--trusted-proxy', proxy], ['--data-mode', 'fixture', '--trusted-proxy', proxy]])
    assert.throws(() => parseHostArguments(args), /^Error: starter_trusted_proxy_invalid\n/u);
});

test('CIDR ranges, comma-separated lists and private-cidr preset match rotating proxies and walk multi-hop chains right-to-left', () => {
  const matcher = parseTrustedProxy('private-cidr');
  assert.equal(matcher.entries.length, PRIVATE_CIDR_PRESET.split(',').length);
  for (const inside of ['10.0.0.1', '10.255.255.254', '::ffff:10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.5',
    '100.64.0.0', '100.127.255.255', 'fc00::1', 'fd12:3456::9']) {
    assert.equal(matcher.matches(inside), true, inside);
  }
  for (const outside of ['11.0.0.1', '172.15.255.255', '172.32.0.1', '192.169.0.1', '100.63.255.255', '100.128.0.0',
    '203.0.113.7', 'fe80::1', '2001:db8::1', 'not-an-ip']) {
    assert.equal(matcher.matches(outside), false, outside);
  }
  const lines: string[] = [];
  const key = hostRequesterKey('10.0.0.0/8, 100.64.0.0/10, fd00::/8', undefined, line => { lines.push(line); })!;
  // Multi-hop chain: spoofed leftmost IP is ignored, trusted proxy hop is skipped, rightmost untrusted buyer IP wins.
  assert.equal(key(request('10.4.2.1', '198.51.100.9, 203.0.113.7, 100.64.1.2')), digest('203.0.113.7'));
  assert.equal(key(request('::ffff:100.64.9.8', ['198.51.100.9', '203.0.113.7', 'fd00::1'])), digest('203.0.113.7'));
  // IPv6 buyer behind IPv6 ULA proxy preserves /64 bucketing.
  assert.equal(key(request('fd00::99', '2001:db8:1:2::5, fd00::10')), key(request('fd00::99', '2001:db8:1:2:ffff::9')));
  // Untrusted peer cannot spoof X-Forwarded-For.
  assert.equal(key(request('198.51.100.5', '203.0.113.7')), requesterKeyFor(request('198.51.100.5')));
  // All-trusted chain or broken hop falls back to peer key and warns once.
  assert.equal(key(request('10.4.2.1', '10.0.0.1, 100.64.1.2')), requesterKeyFor(request('10.4.2.1')));
  assert.equal(key(request('10.4.2.1', '203.0.113.7, garbage, 10.0.0.1')), requesterKeyFor(request('10.4.2.1')));
  assert.equal(lines.length, 1);
  // containerTrustedProxy passes CIDR lists and private-cidr through without reading /proc/net/route.
  assert.equal(containerTrustedProxy('private-cidr', () => { throw new Error('not read'); }), 'private-cidr');
  assert.equal(containerTrustedProxy('10.0.0.0/8,fd00::/8', () => { throw new Error('not read'); }), '10.0.0.0/8,fd00::/8');
});

test('a container reads its own default gateway only for the word gateway', () => {
  const head = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n';
  const route = (destination: string, gateway: string, mask: string) => `eth0\t${destination}\t${gateway}\t0003\t0\t0\t0\t${mask}\t0\t0\t0\n`;
  const table = head + route('00000000', '01ABA8C0', '00000000') + route('00ABA8C0', '00000000', '00FFFFFF');
  assert.equal(containerTrustedProxy('gateway', () => table), '192.168.171.1');
  assert.equal(containerTrustedProxy(proxy, () => { throw new Error('not read'); }), proxy);
  for (const routes of [() => head, () => table + route('00000000', '010011AC', '00000000'), () => { throw new Error('absent'); }])
    assert.throws(() => containerTrustedProxy('gateway', routes), /^Error: starter_trusted_proxy_invalid\n/u);
});

test('behind the proxy the sign-in limit of one buyer does not stop another', async () => {
  const bindings = pendingBindings();
  bindings.requesterKey = hostRequesterKey('127.0.0.1', undefined, () => {});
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
    for (const client of ['203.0.113.7', '203.0.113.99, 203.0.113.7']) assert.equal(await ask(client), 429);
    assert.equal(await ask('203.0.113.8'), 202);
  } finally { server.close(); }
});
