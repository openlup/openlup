import { assertPublicOrigin, fixtureRefusal, fixtureStartupError, type parseHostArguments, type StoreConfig } from '../shared/config.ts';
import { starterDiagnosticCode } from '../shared/refusals.ts';

export interface OriginPolicy {
  originFor(authority: string): string | null;
  secureCookies: boolean;
  partitionedCookies?: boolean;
  devOrigin?: string;
}

const frameHostname = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])$/u;
export const actionAdmissionDocs = 'https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/build/customize-the-starter.md#own-the-client';
type Admission = { ok: true; origin: string } | { ok: false; code: string; fix: string; docs: string };
const sameOriginRequired = { ok: false, code: 'starter_same_origin_required',
  fix: 'Open the configured store origin in your browser and send the action with shared/transport.ts act().',
  docs: actionAdmissionDocs } as const;

export function previewOriginOptions(config: StoreConfig, options: ReturnType<typeof parseHostArguments>) {
  const origins = options.publicOrigins?.map(publicOrigin => {
    const candidate = { publicOrigin, allowInsecurePublicOrigin: config.allowInsecurePublicOrigin === true };
    try { assertPublicOrigin(candidate); }
    catch (error) {
      const code = starterDiagnosticCode(error);
      if (!code) throw error;
      throw fixtureStartupError(fixtureRefusal(code, 'A --public-origin value failed validation.',
        'The option uses the configured public origin rules.', 'Supply a canonical origin and use HTTPS for non-loopback hosts.'));
    }
    return new URL(candidate.publicOrigin);
  }) ?? (config.publicOrigin && options.port !== 0 ? [new URL(config.publicOrigin)] : []);
  if (new Set(origins.map(origin => origin.host)).size !== origins.length) {
    throw fixtureStartupError(fixtureRefusal('starter_public_origin_authority_duplicate', 'Two --public-origin values share an HTTP Host value.',
      'The host selects one origin from the request Host.', 'Supply only one origin per canonical hostname and port.'));
  }
  let frameAncestor: string | undefined;
  if (options.fixtureFrameAncestor !== undefined) {
    if (!origins.length || origins.some(origin => origin.protocol !== 'https:')) {
      throw fixtureStartupError(fixtureRefusal('starter_fixture_frame_https_required', 'A framed fixture preview has no HTTPS origin or admits an HTTP origin.',
        'The partitioned session cookie requires HTTPS.', 'Configure an HTTPS public origin or pass HTTPS --public-origin values.'));
    }
    const candidate = { publicOrigin: options.fixtureFrameAncestor, allowInsecurePublicOrigin: true };
    const invalidAncestor = () => fixtureStartupError(fixtureRefusal('starter_fixture_frame_ancestor_invalid',
      'The frame ancestor is not a canonical HTTP or HTTPS origin usable in a framing policy.',
      'The framing policy matches a single scheme, hostname and port.', 'Pass a canonical origin without credentials, path, query or fragment.'));
    try { assertPublicOrigin(candidate); }
    catch { throw invalidAncestor(); }
    // URL host syntax permits delimiters that a CSP source expression cannot contain.
    if (!frameHostname.test(new URL(candidate.publicOrigin).hostname)) throw invalidAncestor();
    frameAncestor = candidate.publicOrigin;
  }
  return { origins, frameAncestor };
}

/** Use canonical origins. Forwarded headers are deliberately not inputs. */
export function createOriginPolicy(config: Pick<StoreConfig, 'publicOrigin'>, port: number,
  origins = config.publicOrigin ? [new URL(config.publicOrigin)] : [], devOrigin?: string, partitionedCookies = false): OriginPolicy {
  const authorities = new Map(origins.length ? origins.map(origin => [origin.host, origin.origin] as const)
    : [`127.0.0.1:${port}`, `localhost:${port}`].map(authority => [authority, `http://${authority}`] as const));
  if (devOrigin) {
    const dev = new URL(devOrigin);
    if (!authorities.has(dev.host)) authorities.set(dev.host, dev.origin);
  }
  return {
    originFor: authority => authorities.get(authority) ?? null,
    ...(devOrigin ? { devOrigin } : {}),
    secureCookies: origins.length > 0 && origins.every(origin => origin.protocol === 'https:'),
    ...(partitionedCookies ? { partitionedCookies: true } : {}),
  };
}

function singleHeader(rawHeaders: readonly string[], name: string): string | null {
  const values: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) values.push(rawHeaders[index + 1] ?? '');
  }
  return values.length === 1 && values[0] && !values[0].includes(',') ? values[0] : null;
}

/** Validate a single admitted Host header before route dispatch (used by webhook ingress and same-origin admission). */
export function admitHost(policy: OriginPolicy, rawHeaders: readonly string[]): Admission {
  const host = singleHeader(rawHeaders, 'host');
  const origin = host === null ? null : policy.originFor(host);
  if (origin === null) return { ok: false, code: 'starter_local_host_required',
    fix: 'Use the configured store URL and forward its canonical Host header once.', docs: actionAdmissionDocs };
  return { ok: true, origin };
}

/** Reject duplicates before Node's normalized headers can discard a value. */
export function admitRequest(policy: OriginPolicy, method: string, rawHeaders: readonly string[]): Admission {
  const hostAdmission = admitHost(policy, rawHeaders);
  if (!hostAdmission.ok) return hostAdmission;
  const origin = hostAdmission.origin;
  // Duplicate/multi-valued Origin is ambiguous even on a read.
  const originCount = rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'origin').length;
  const suppliedOrigin = singleHeader(rawHeaders, 'origin');
  if (originCount && suppliedOrigin === null) return sameOriginRequired;
  if (method !== 'GET' && method !== 'HEAD') {
    if (suppliedOrigin !== origin || singleHeader(rawHeaders, 'x-starter-request') !== '1'
      || singleHeader(rawHeaders, 'content-type')?.split(';')[0]?.trim() !== 'application/json') {
      return policy.devOrigin ? { ...sameOriginRequired,
        fix: `Send JSON with the shared transport and preserve the original Host and Origin when proxying from ${policy.devOrigin}.`,
      } : sameOriginRequired;
    }
  }
  return { ok: true, origin };
}
