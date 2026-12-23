import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

/** One written form for each address: a plain IPv4 text, also from its IPv6 mapping, or the short IPv6 text. */
export function canonicalAddress(text: string): string | undefined {
  const plain = text.replace(/^::ffff:(?=\d+\.)/iu, '');
  const kind = isIP(plain);
  if (kind === 4) return plain;
  return kind === 6 ? URL.parse(`http://[${plain}]/`)?.hostname.slice(1, -1) : undefined;
}

/** The requester key of a host behind one reverse proxy. Only that socket peer may name the
 * client, with exactly one address in one X-Forwarded-For header; anything else from it names
 * nobody, and quotas then fail closed. The header of every other peer is ignored. */
export function trustedProxyRequester(proxy: string): (request: IncomingMessage) => string | undefined {
  const trusted = canonicalAddress(proxy);
  return request => {
    const peer = canonicalAddress(request.socket.remoteAddress ?? '');
    let client = peer;
    if (peer !== undefined && peer === trusted) {
      const names = request.rawHeaders.filter((_, index) => index % 2 === 0).map(name => name.toLowerCase());
      const only = names.indexOf('x-forwarded-for');
      client = only >= 0 && only === names.lastIndexOf('x-forwarded-for')
        ? canonicalAddress(request.rawHeaders[only * 2 + 1]!.trim()) : undefined;
    }
    return client === undefined ? undefined : createHash('sha256').update(client).digest('hex');
  };
}
