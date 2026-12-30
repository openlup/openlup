import { basename, dirname, resolve } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { assertPublicOrigin, fixtureRefusal, fixtureStartupError, parseHostArguments, storeMode, type StoreConfig } from '../shared/config.ts';
import { starterDiagnosticCode } from '../shared/refusals.ts';
import * as quoteSecret from './quote-secret.ts';
import { runtimeMounted } from './runtime-database.ts';

const starterDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const starterBaseDir = basename(starterDir) === '_managed' ? dirname(starterDir) : starterDir;
/** Resolve the writable runtime data directory, honoring OPENLUP_DATA_DIR when set. */
export const resolveDataDirectory = (sourceEnv: Readonly<Record<string, string | undefined>> = env): string =>
  sourceEnv.OPENLUP_DATA_DIR?.trim() ? resolve(sourceEnv.OPENLUP_DATA_DIR.trim()) : resolve(starterBaseDir, '.context');

export interface OriginPolicy {
  originFor(authority: string): string | null;
  secureCookies: boolean;
  partitionedCookies?: boolean;
  devOrigin?: string;
}

const frameHostname = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])$/u;
export const actionAdmissionDocs = 'https://github.com/openlup/openlup/blob/main/packages/core/docs/guide/how-to/build/own-the-client.md';
type Admission = { ok: true; origin: string } | { ok: false; code: string; fix: string; docs: string };
const sameOriginRequired = { ok: false, code: 'starter_same_origin_required',
  fix: 'Open the configured store origin in your browser and send the action with shared/transport.ts act().',
  docs: actionAdmissionDocs } as const;

const nonEmptyEnv = (value: string | undefined): string | undefined => value?.trim() || undefined;
const badPortable = (code: string, observed: string, cause: string, fix: string) => fixtureStartupError(fixtureRefusal(code, observed, cause, fix));
function parseRuntimeSecretEnv(raw: string | undefined, code: 'starter_otp_secret_invalid' | 'starter_oauth_cookie_secret_invalid', name: string): string | undefined {
  if (!raw) return undefined;
  if (raw.length < 32 || raw.length > 4096 || raw.trim() !== raw || /[\p{Cc}\p{Cf}]/u.test(raw))
    throw badPortable(code, `${name} is invalid or shorter than 32 characters.`, `${name} must be a trimmed secret string of at least 32 characters.`, `Set ${name} to a strong secret of at least 32 characters, or unset it.`);
  return raw;
}
function parseEnvDatabaseUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim(), parsedDb = URL.parse(trimmed);
  if (parsedDb?.protocol !== 'postgresql:' && parsedDb?.protocol !== 'postgres:')
    throw badPortable('starter_runtime_connection_required', 'DATABASE_URL does not contain a valid PostgreSQL URL.', 'The host requires a postgresql:// or postgres:// runtime connection URL.', 'Set DATABASE_URL to a valid PostgreSQL runtime connection URL.');
  return trimmed;
}
function parseEnvPort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const numeric = Number(raw);
  if (!/^[1-9]\d{0,4}$/u.test(raw) || numeric < 1 || numeric > 65535)
    throw badPortable('starter_port_invalid', 'The PORT environment variable is invalid.', 'PORT must be an integer from 1 to 65535.', 'Set PORT to an integer from 1 to 65535, or unset it.');
  return numeric;
}
/** Parse host CLI arguments together with portable environment configuration so DB/port guards apply before dispatch. */
export function parsePortableHostArguments(rawArgs: readonly string[], sourceEnv: Readonly<Record<string, string | undefined>> = env,
  mounted = runtimeMounted(), readEnv = true) {
  const modeIndex = rawArgs.indexOf('--data-mode');
  const envDatabaseUrl = readEnv && !(modeIndex >= 0 && rawArgs[modeIndex + 1] === 'fixture')
    && !rawArgs.includes('--database-url') && !rawArgs.includes('--database-url-file') && !mounted ? parseEnvDatabaseUrl(sourceEnv.DATABASE_URL) : undefined;
  const envPort = readEnv && !rawArgs.includes('--port') ? parseEnvPort(sourceEnv.PORT) : undefined;
  const parsePort = envPort === undefined ? undefined : envPort >= 1024 ? envPort : ['http://127.0.0.1:4319', 'http://localhost:4319', 'http://[::1]:4319'].some(o => rawArgs.includes(o)) ? 4320 : undefined;
  const options = parseHostArguments(parsePort === undefined ? rawArgs : [...rawArgs, '--port', String(parsePort)], true, mounted || Boolean(envDatabaseUrl));
  if (envPort !== undefined && envPort < 1024 && options.devOrigin !== undefined && Number(new URL(options.devOrigin).port) === envPort)
    throw badPortable('starter_dev_origin_invalid', 'The development origin or listener is invalid.', 'The development server and host use distinct ports on loopback.', 'Use --listen 127.0.0.1 and --dev-origin http://127.0.0.1:<dev-port>, http://localhost:<dev-port> or http://[::1]:<dev-port>.');
  return { options, portable: resolvePortableHostEnv(options, rawArgs, readEnv ? sourceEnv : {}, mounted, envDatabaseUrl) };
}
/** Resolve portable environment configuration with CLI flags taking precedence. */
export function resolvePortableHostEnv(parsed: ReturnType<typeof parseHostArguments>, rawArgs: readonly string[],
  sourceEnv: Readonly<Record<string, string | undefined>> = env, mounted = runtimeMounted(), prevalidatedDbUrl?: string) {
  return {
    port: !rawArgs.includes('--port') ? (parseEnvPort(sourceEnv.PORT) ?? parsed.port) : parsed.port,
    databaseUrl: prevalidatedDbUrl ?? (parsed.dataMode !== 'fixture' && !parsed.databaseUrl && !parsed.databaseUrlFile && !mounted ? parseEnvDatabaseUrl(sourceEnv.DATABASE_URL) : undefined),
    configuration: parsed.configuration ?? (!rawArgs.includes('--configuration') ? nonEmptyEnv(sourceEnv.OPENLUP_CONFIGURATION) : undefined),
    rawPublicOrigin: !parsed.publicOrigins?.length && sourceEnv.OPENLUP_PUBLIC_ORIGIN ? sourceEnv.OPENLUP_PUBLIC_ORIGIN : undefined,
    trustedProxy: parsed.trustedProxy ?? nonEmptyEnv(sourceEnv.OPENLUP_TRUSTED_PROXY) ?? nonEmptyEnv(sourceEnv.OPENLUP_STARTER_TRUSTED_PROXY),
    explicitDataDir: Boolean(nonEmptyEnv(sourceEnv.OPENLUP_DATA_DIR)), dataDir: resolveDataDirectory(sourceEnv),
    otpSecret: parseRuntimeSecretEnv(sourceEnv.OPENLUP_OTP_SECRET, 'starter_otp_secret_invalid', 'OPENLUP_OTP_SECRET'),
    oauthCookieSecret: parseRuntimeSecretEnv(sourceEnv.OPENLUP_OAUTH_COOKIE_SECRET, 'starter_oauth_cookie_secret_invalid', 'OPENLUP_OAUTH_COOKIE_SECRET'),
    quoteAcceptanceKeyring: parsed.quoteAcceptanceKeyFile === undefined ? quoteSecret.readQuoteAcceptanceKeyringFromEnv?.(sourceEnv) : undefined,
    publicationPassword: parsed.cataloguePublicationPasswordFile === undefined ? nonEmptyEnv(sourceEnv.OPENLUP_CATALOGUE_PUBLICATION_PASSWORD) : undefined,
  };
}
/** Validate and apply OPENLUP_PUBLIC_ORIGIN, preserving test_store HTTPS enforcement. */
export function applyEnvPublicOrigin(baseConfig: StoreConfig, rawPublicOrigin: string | undefined): StoreConfig {
  if (rawPublicOrigin === undefined) return baseConfig;
  const candidate = { publicOrigin: rawPublicOrigin, allowInsecurePublicOrigin: storeMode(baseConfig).mode === 'test_store' ? false : baseConfig.allowInsecurePublicOrigin === true };
  try { assertPublicOrigin(candidate); } catch (error) {
    const code = starterDiagnosticCode(error);
    if (!code) throw error;
    throw badPortable(code, 'OPENLUP_PUBLIC_ORIGIN failed validation.', 'OPENLUP_PUBLIC_ORIGIN uses the store public origin and TLS rules.', 'Set OPENLUP_PUBLIC_ORIGIN to a canonical origin and use HTTPS for non-loopback hosts.');
  }
  return { ...baseConfig, publicOrigin: candidate.publicOrigin };
}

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
