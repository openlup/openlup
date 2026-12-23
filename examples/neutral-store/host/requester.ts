import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { checkedRequesterKey, digestAddress, requesterKeyFor } from './bindings.ts';
import { fixtureRefusal, fixtureStartupError } from '../shared/config.ts';

export type RequesterKey = (request: IncomingMessage) => string | undefined;

const refuse = (code: string, observed: string, cause: string, fix: string): never => {
  throw fixtureStartupError(fixtureRefusal(code, observed, cause, fix));
};
const refuseProxy = (observed: string): never => refuse('starter_trusted_proxy_invalid', observed,
  'The host reads a buyer address only from one reverse proxy that the operator names.',
  'Name the one IP address from which the proxy connects. A Compose store also accepts OPENLUP_STARTER_TRUSTED_PROXY=gateway.');

/** One written form for each address: a plain IPv4 text, also from its IPv6 mapping, or the short IPv6 text. */
export function canonicalAddress(text: string): string | undefined {
  if (isIP(text) !== 6) return isIP(text) === 4 ? text : undefined;
  // The URL parser writes every spelling of a mapped address as ::ffff:hhhh:hhhh, and refuses a zone.
  const short = URL.parse(`http://[${text}]/`)?.hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/u.exec(short ?? '');
  return mapped ? mapped.slice(1).map(part => parseInt(part, 16)).flatMap(pair => [pair >> 8, pair & 255]).join('.') : short;
}

/** One client usually holds a whole IPv6 /64 network, so its addresses count together. */
function clientNetwork(address: string): string {
  if (!address.includes(':')) return address;
  const [head = [], tail = []] = address.split('::').map(side => side.split(':').filter(Boolean));
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** The key of a host behind one reverse proxy. Only that socket peer may name a client, and only
 * the last X-Forwarded-For address counts: the proxy added it, a client can write only before it.
 * Without such an address the request keeps the key of the proxy, so all of them share one limit. */
function trustedProxyRequester(proxy: string, warn: (line: string) => void): RequesterKey {
  let warned = false;
  return request => {
    if (canonicalAddress(request.socket.remoteAddress ?? '') !== proxy) return requesterKeyFor(request);
    const client = canonicalAddress([request.headers['x-forwarded-for'] ?? []].flat().join(',').split(',').at(-1)!.trim());
    if (client !== undefined) return digestAddress(clientNetwork(client));
    if (!warned) warn('OPENLUP_W_STARTER_FORWARDED_ADDRESS_MISSING: The trusted proxy sent a request without a client address, '
      + 'so such requests share one limit. Fix: let the proxy set or append X-Forwarded-For with the address of its client.\n');
    warned = true;
    return requesterKeyFor(request);
  };
}

/** The one source of requester keys for a database host: the named proxy, the store's own function, or neither. */
export function hostRequesterKey(proxy: string | undefined, replacement: unknown,
  warn: (line: string) => void = line => { process.stderr.write(line); }): RequesterKey | undefined {
  if (proxy === undefined) return replacement === undefined ? undefined : checkedRequesterKey(replacement);
  if (replacement !== undefined) refuse('starter_trusted_proxy_conflict',
    'A trusted proxy and providerBindings.requesterKey were both supplied.', 'One rule decides which requests share a limit.',
    'Remove the trusted proxy option, or remove requesterKey from owned/host-mount.ts.');
  return trustedProxyRequester(canonicalAddress(proxy) ?? refuseProxy('The trusted proxy is not one IP address.'), warn);
}

/** The container entry reads the word `gateway` as the address of its own default route: a proxy on the
 * machine reaches the published loopback port from there. The host option itself takes an address only. */
export function containerTrustedProxy(value: string, routes = () => readFileSync('/proc/net/route', 'utf8')): string {
  if (value !== 'gateway') return value;
  let table = '';
  try { table = routes(); } catch { /* The refusal below names the fix. */ }
  const gateways = new Set(table.split('\n').map(line => line.trim().split(/\s+/u))
    .filter(row => row[1] === '00000000' && row[7] === '00000000' && /^[\dA-F]{8}$/u.test(row[2] ?? '') && row[2] !== '00000000')
    .map(row => row[2]!.match(/../gu)!.reverse().map(part => parseInt(part, 16)).join('.')));
  return gateways.size === 1 ? [...gateways][0]! : refuseProxy('The container has no single default gateway.');
}
