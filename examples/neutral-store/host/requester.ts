import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { canonicalAddress, checkedRequesterKey, clientNetwork, digestAddress, requesterKeyFor } from './bindings.ts';
import { fixtureRefusal, fixtureStartupError } from '../shared/config.ts';

export { canonicalAddress };
export type RequesterKey = (request: IncomingMessage) => string | undefined;

const refuse = (code: string, observed: string, cause: string, fix: string): never => {
  throw fixtureStartupError(fixtureRefusal(code, observed, cause, fix));
};
const refuseProxy = (observed: string): never => refuse('starter_trusted_proxy_invalid', observed,
  'The host reads a buyer address only from reverse proxies that the operator names.',
  'Name a comma-separated list of IP addresses, CIDR ranges, or private-cidr. A Compose store also accepts OPENLUP_STARTER_TRUSTED_PROXY=gateway.');

export const PRIVATE_CIDR_PRESET = '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7';

export interface TrustedProxyMatcher {
  readonly entries: readonly string[];
  matches(address: string): boolean;
}

function ipBits(canonical: string): { family: 4 | 6; value: bigint } {
  if (!canonical.includes(':')) {
    const [a, b, c, d] = canonical.split('.').map(Number);
    return { family: 4, value: (BigInt(a!) << 24n) | (BigInt(b!) << 16n) | (BigInt(c!) << 8n) | BigInt(d!) };
  }
  const [head = [], tail = []] = canonical.split('::').map(side => side.split(':').filter(Boolean));
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  return { family: 6, value: groups.reduce((acc, part) => (acc << 16n) | BigInt(parseInt(part, 16)), 0n) };
}

function parseProxyEntry(raw: string) {
  const parts = raw.split('/');
  if (parts.length > 2) refuseProxy('A trusted proxy entry is malformed.');
  const host = parts[0]!, canonical = canonicalAddress(host) ?? refuseProxy('A trusted proxy entry is not a valid IP address or CIDR range.');
  const parsed = ipBits(canonical), maxBits = parsed.family === 4 ? 32 : 128;
  if (parts.length === 1) return { family: parsed.family, network: parsed.value, shift: 0n, label: `${canonical}/${maxBits}` };
  if (host.includes(':') !== canonical.includes(':')) refuseProxy('A trusted proxy CIDR range mixes IPv4 and IPv6 syntax.');
  const bitsText = parts[1]!, bits = Number(bitsText);
  if (!/^[1-9]\d*$/u.test(bitsText) || bits > maxBits) refuseProxy('A trusted proxy CIDR prefix length is invalid.');
  const shift = BigInt(maxBits - bits);
  return { family: parsed.family, network: parsed.value >> shift, shift, label: `${canonical}/${bits}` };
}

/** Parse and validate one or more trusted reverse-proxy IPs, CIDRs, or the `private-cidr` preset. */
export function parseTrustedProxy(value: string): TrustedProxyMatcher {
  const rawEntries = value.split(',').map(item => item.trim());
  if (!rawEntries.length || rawEntries.some(item => !item)) refuseProxy('The trusted proxy setting contains an empty entry.');
  const rules = rawEntries.flatMap(item => item === 'private-cidr' ? PRIVATE_CIDR_PRESET.split(',') : [item]).map(parseProxyEntry);
  return {
    entries: rules.map(rule => rule.label),
    matches(address: string): boolean {
      const canonical = canonicalAddress(address);
      if (canonical === undefined) return false;
      const parsed = ipBits(canonical);
      return rules.some(rule => rule.family === parsed.family && (parsed.value >> rule.shift) === rule.network);
    },
  };
}

function forwardedClientAddress(forwarded: string | string[] | undefined, matcher: TrustedProxyMatcher): string | undefined {
  if (forwarded === undefined) return undefined;
  const hops = [forwarded].flat().join(',').split(',');
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    const hop = canonicalAddress(hops[index]!.trim());
    if (hop === undefined) return undefined;
    if (!matcher.matches(hop)) return hop;
  }
  return undefined;
}

/** The key of a host behind trusted reverse proxies. Only a trusted socket peer may name a client,
 * walking X-Forwarded-For right-to-left past trusted proxy hops to the rightmost untrusted client IP.
 * Without a valid client address the request keeps the key of the proxy, so they share one limit. */
function trustedProxyRequester(matcher: TrustedProxyMatcher, warn: (line: string) => void): RequesterKey {
  let warned = false;
  return request => {
    const peer = canonicalAddress(request.socket.remoteAddress?.trim() ?? '');
    if (!peer || !matcher.matches(peer)) return requesterKeyFor(request);
    const client = forwardedClientAddress(request.headers['x-forwarded-for'], matcher);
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
  return trustedProxyRequester(parseTrustedProxy(proxy), warn);
}

/** The container entry reads the word `gateway` as the address of its own default route: a proxy on the
 * machine reaches the published loopback port from there. Other proxy rules pass through unchanged. */
export function containerTrustedProxy(value: string, routes = () => readFileSync('/proc/net/route', 'utf8')): string {
  if (value !== 'gateway') return value;
  let table = '';
  try { table = routes(); } catch { /* The refusal below names the fix. */ }
  const gateways = new Set(table.split('\n').map(line => line.trim().split(/\s+/u))
    .filter(row => row[1] === '00000000' && row[7] === '00000000' && /^[\dA-F]{8}$/u.test(row[2] ?? '') && row[2] !== '00000000')
    .map(row => row[2]!.match(/../gu)!.reverse().map(part => parseInt(part, 16)).join('.')));
  return gateways.size === 1 ? [...gateways][0]! : refuseProxy('The container has no single default gateway.');
}
