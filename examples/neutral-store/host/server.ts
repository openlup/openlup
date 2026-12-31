import { z } from 'zod';
import { storefrontV1Root } from '../shared/action-path.ts';
import { actionBound, trialAction, trialAvailable, trialGuide, inputFix, inputs, values, trialStatus, discovery, checkoutScope as trialScope } from './storefront-v1.ts';
import { addFixtureBanner } from '../shared/fixture-banner.ts';
import { addStoreSign, storeSign } from '../shared/store-sign.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename as pathBasename, dirname as pathDirname, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProductOfferFacts } from '@openlup/platform/marketing';
import { formatDecimalAmount, toDisplayAmount } from '@openlup/platform/storefront';
import { assertConfig, fixtureRefusal, fixtureStartupError, hostArgumentFlags, type StoreConfig } from '../shared/config.ts';
import { selectCatalogueProduct, type StarterCatalogueItem } from '../shared/catalogue-products.ts';
import type { CurrentOffers } from './catalogue-storefront.ts';
import { isRecord, smallestCart, type Cart, type PageOffer } from '../shared/offer.ts';
import { nonSsrOwnedPaths, resolveRoute } from '../shared/routes.ts';
import { selectionEntryPath } from '../shared/selection-entry.ts';
import { applicationRoot, clientRefusal, isWithin, matchesClientPrefix, readClientUnit } from '../client-unit.mjs';
import { fixtureBuildInputDigest, clientAssetCandidate, clientBuildHeader, clientForPath, inspectClientBuilds } from './client-builds.ts';
import { addHostPolicy, readHostPolicy } from './content-policy.ts';
import { readQuoteAcceptanceKeyring } from './quote-secret.ts';
import { isInstallationRefusal, readStarterDiagnostic } from '../shared/refusals.ts';
import { runtimeConnectionString, runtimeMounted, runtimeTarget } from './runtime-database.ts';
import { assertStoreDatabaseUrl } from './demonstration-marker.ts';
import { checkoutScopeHeader, isOperation, isStoreOperation, operations } from '../shared/api.ts';
import type { ActionResult } from '../shared/api.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { checkedRequesterKey, dispatchAction, inspectActionEnvelope, isHostFailure, malformedEnvelopeResponse, pendingBindings, prepareActionSuccess, prepareWireRefusal,
  prepareWireSuccess, requesterKeyFor, validateActionInput, type ActionContext, type ApplicationBindings } from './bindings.ts';
import { composeStoreOperations, loadStoreMount, mountedPaymentRefusal, refuseUnusedProviderSeams, resolveStoreMountInput, storeMountPath, type ProviderWebhookRoute } from './store-operations.ts';
import { normalizeStoreJobsMount, createStarterCronRoutes, type StarterCronRoute } from './store-jobs.ts';
import type { PaymentElementCspDirectives } from '../shared/payment-element.ts';
import { actionAdmissionDocs, applyEnvPublicOrigin, createOriginPolicy, admitHost, admitRequest, parsePortableHostArguments, previewOriginOptions } from './origin-policy.ts';
import { readRawBody, WebhookBodyTooLargeError } from '@openlup/platform/http';
import { handleAuthHttpRequest } from './auth-routes.ts';
import { containerTrustedProxy, hostRequesterKey } from './requester.ts';
import type { createFixtureHost } from './fixture-mode.ts';
import { applyFixtureLiveStock } from './fixture-actions.ts';
import { superviseWorker } from './background-work.ts';

const paymentElementPath = '/api/payment-element.js';
const fixturePaymentElement = '/assets/fixture-payment-element.js';
const fixturePaymentRoot = resolve(applicationRoot, '.context/fixture-browser');
const fixturePaymentFile = resolve(fixturePaymentRoot, 'fixture-payment-element.js');
const defaultStaticRoot = resolve(applicationRoot, 'dist');
export interface StarterCutover {
  readonly storeId: string;
  readonly buildId: string;
  readonly requiredJobIds: readonly string[];
  readonly artifacts: ReturnType<typeof starterArtifacts>;
}
type ApplicationMode = { dataMode: 'preview' | 'database'; cutover?: StarterCutover }
  | { dataMode: 'fixture'; fixture: Awaited<ReturnType<typeof createFixtureHost>> };
/** A direct host start has no lifecycle command around it, so Node prints this text instead of a bare code and frames. */
function withGuidance(error: unknown): unknown {
  const diagnostic = isCliHostInvocation ? readStarterDiagnostic(error) : undefined;
  // Product facts carry a subject and keep their own report.
  if (diagnostic?.guidance?.fix && !diagnostic.guidance.subject) (error as Error).stack = `${diagnostic.code}\nPath: ${diagnostic.guidance.path}\nFix: ${diagnostic.guidance.fix}`;
  return error;
}
const rawHostArgs = process.argv.slice(2);
const canonicalEntryPath = (path: string): string => {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
};
const hostModulePath = canonicalEntryPath(fileURLToPath(import.meta.url));
const isCliHostInvocation = Boolean(process.argv[1]
  && (process.argv[1] === '-' || canonicalEntryPath(process.argv[1]) === hostModulePath));
const hasHostFlags = rawHostArgs.length > 0 && hostArgumentFlags.has(rawHostArgs[0]!);
const parsedArgs = isCliHostInvocation || hasHostFlags ? rawHostArgs : [];
const { options, portable: portableEnv } = parsePortableHostArguments(parsedArgs, undefined, isCliHostInvocation && runtimeMounted(), isCliHostInvocation);
let unit = readClientUnit();
if (unit && options.staticRoot) throw clientRefusal('starter_client_static_root_conflict', 'Both host.client and --static-root select a build.',
  'The host needs one source of client routing.', 'Remove --static-root to use the declared client.');
let clientBuilds: Awaited<ReturnType<typeof inspectClientBuilds>>;
try {
  clientBuilds = await inspectClientBuilds(defaultStaticRoot, unit, options.staticRoot);
} catch (error) {
  if (isCliHostInvocation || Boolean(options.staticRoot) || (error as { code?: string })?.code !== 'starter_static_root_invalid') throw error;
  clientBuilds = [];
}
const hostPolicy = await readHostPolicy(applicationRoot);
let managedRoot = clientBuilds.find(build => build.name === 'managed')?.root ?? defaultStaticRoot;
const config = applyEnvPublicOrigin(selectConfiguration(portableEnv.configuration), portableEnv.rawPublicOrigin);
try { assertConfig(config); }
catch (error) { throw withGuidance(error); }
const ownedStoreMount = await loadStoreMount();
const configuredPort = portableEnv.port;
// Listening on the container bridge is an explicit argument; Compose publishes loopback only.
const host = options.listen;
const { origins, frameAncestor } = previewOriginOptions(config, { ...options, port: configuredPort });
const originPolicy = createOriginPolicy(config, configuredPort, origins, options.devOrigin, Boolean(frameAncestor));
const maxBodyBytes = 64 * 1024;
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.map': 'application/json',
};
const staticAssetExtensions = new Set([...Object.keys(contentTypes), '.wasm', '.txt', '.xml', '.webmanifest', '.pdf']);
const moduleSourceExtensions = new Set(['.ts', '.tsx', '.jsx', '.mts', '.cts', '.cjs']);

const defaultCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const fixtureDefaultCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const allowedCspSource = /^https:\/\/(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::([1-9]\d{0,4}))?$/;

function hostOptionRefusal(code: string, observed: string, cause: string, fix: string, recheck: string): Error {
  return new Error(`${code}\nObserved: ${observed}\nCause: ${cause}\nFix: ${fix}\nRecheck: ${recheck}`);
}

function inServedRoot(path: string): boolean {
  return isWithin(managedRoot, path) || clientBuilds.some(build => isWithin(build.root, path));
}

async function readDatabaseUrl(file: string): Promise<string> {
  const path = await realpath(file).catch(() => undefined);
  if (inServedRoot(resolve(file)) || (path && inServedRoot(path))) {
    throw fixtureStartupError(fixtureRefusal('starter_database_url_file_exposed',
      'The database URL file is inside the static root.', 'Files in the static root can be served over HTTP.',
      'Pass a private file outside the static root to --database-url-file.'));
  }
  const info = path && await stat(path).catch(() => undefined);
  const url = path && info && info.isFile() && (await readFile(path, 'utf8').catch(() => '')).trim();
  if (!url) {
    throw fixtureStartupError(fixtureRefusal('starter_database_url_file_unreadable',
      'The database URL file is missing, unreadable or empty.', 'The host needs a connection string from the supplied file.',
      'Pass a readable private file containing the runtime connection string to --database-url-file.'));
  }
  const parsed = URL.parse(url);
  if (parsed?.protocol !== 'postgresql:' && parsed?.protocol !== 'postgres:') {
    throw fixtureStartupError(fixtureRefusal('starter_runtime_connection_required',
      'The database URL file does not contain a PostgreSQL URL.', 'The host needs a PostgreSQL runtime connection.',
      'Correct the runtime connection string in the private file.'));
  }
  return url;
}

async function assertPrivateHostFiles(files: readonly (string | undefined)[]): Promise<void> {
  for (const file of files) {
    if (file === undefined) continue;
    let cursor = resolve(file), path = cursor;
    for (const tail: string[] = [];;) {
      try { path = resolve(await realpath(cursor), ...tail); break; }
      catch { const parent = pathDirname(cursor); if (parent === cursor) break; tail.unshift(pathBasename(cursor)); cursor = parent; }
    }
    if (inServedRoot(path) || inServedRoot(resolve(file))) {
      throw fixtureStartupError(fixtureRefusal('starter_host_credential_file_exposed',
        'A host credential file is inside the supplied static root.', 'Files in the static root can be served over HTTP.',
        'Keep host credential files outside the directory passed to --static-root.'));
    }
  }
}

function invalidCspSources(observed = 'A payment form CSP source list is invalid.'): Error {
  return hostOptionRefusal('starter_csp_source_invalid', observed,
    'The host accepts only lists of HTTPS hosts with optional ports from 1 to 65535.',
    'Set the required HTTPS hosts as arrays in owned/payment-rail.ts.',
    'Start the host again and check the Content-Security-Policy header.');
}

function isLoopbackHttpOrigin(entry: string): boolean {
  const parsed = URL.parse(entry);
  return Boolean(parsed && parsed.origin === entry && parsed.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname));
}

function validateCspSources(items: unknown): string[] {
  if (items === undefined) return [];
  if (!Array.isArray(items)) throw invalidCspSources();
  const entries: readonly unknown[] = items;
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') throw invalidCspSources();
    const match = allowedCspSource.exec(entry);
    if ((!match || Number(match[1] ?? 0) > 65535) && !isLoopbackHttpOrigin(entry)) throw invalidCspSources();
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function mergePaymentElementCsp(base?: PaymentElementCspDirectives, extra?: PaymentElementCspDirectives): PaymentElementCspDirectives | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  if (!isRecord(base) || !isRecord(extra)) throw invalidCspSources('The payment form CSP must be supplied as an object of source lists.');
  const combine = (a: unknown, b: unknown): readonly string[] | undefined => {
    if (a === undefined && b === undefined) return undefined;
    if ((a !== undefined && !Array.isArray(a)) || (b !== undefined && !Array.isArray(b))) throw invalidCspSources();
    return [...new Set([...(a ?? []), ...(b ?? [])] as string[])];
  };
  const left = base as PaymentElementCspDirectives;
  const right = extra as PaymentElementCspDirectives;
  const scriptSrc = combine(left.scriptSrc, right.scriptSrc);
  const styleSrc = combine(left.styleSrc, right.styleSrc);
  const frameSrc = combine(left.frameSrc, right.frameSrc);
  const childSrc = combine(left.childSrc, right.childSrc);
  const connectSrc = combine(left.connectSrc, right.connectSrc);
  const imgSrc = combine(left.imgSrc, right.imgSrc);
  return {
    ...(scriptSrc === undefined ? {} : { scriptSrc }),
    ...(styleSrc === undefined ? {} : { styleSrc }),
    ...(frameSrc === undefined ? {} : { frameSrc }),
    ...(childSrc === undefined ? {} : { childSrc }),
    ...(connectSrc === undefined ? {} : { connectSrc }),
    ...(imgSrc === undefined ? {} : { imgSrc }),
  };
}

export function buildContentSecurityPolicy(
  paymentCsp?: PaymentElementCspDirectives,
  options?: { allowDataUris?: boolean },
): string {
  const allowDataUris = options?.allowDataUris === true;
  const fallbackCsp = allowDataUris ? fixtureDefaultCsp : defaultCsp;
  if (paymentCsp === undefined) return fallbackCsp;
  if (!isRecord(paymentCsp)) throw invalidCspSources('The payment form CSP must be supplied as an object of source lists.');
  const script = validateCspSources(paymentCsp.scriptSrc);
  const style = validateCspSources(paymentCsp.styleSrc);
  const frame = validateCspSources(paymentCsp.frameSrc);
  const child = validateCspSources(paymentCsp.childSrc);
  const connect = validateCspSources(paymentCsp.connectSrc);
  const img = validateCspSources(paymentCsp.imgSrc);
  if (!script.length && !style.length && !frame.length && !child.length && !connect.length && !img.length) return fallbackCsp;
  const directives = [
    "default-src 'self'",
    `script-src ${["'self'", ...script].join(' ')}`,
    `style-src ${["'self'", "'unsafe-inline'", ...style].join(' ')}`,
    `img-src ${["'self'", ...img, ...(allowDataUris ? ['data:'] : [])].join(' ')}`,
    allowDataUris ? "font-src 'self' data:" : "font-src 'self'",
    `connect-src ${["'self'", ...connect].join(' ')}`,
    ...(frame.length ? [`frame-src ${frame.join(' ')}`] : []),
    ...(child.length ? [`child-src ${child.join(' ')}`] : []),
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ];
  return directives.join('; ');
}

export interface ViteDevHandle {
  root: string;
  middlewares: (request: IncomingMessage, response: ServerResponse, next: (error?: unknown) => void) => void;
  transformIndexHtml: (url: string, html: string) => Promise<string>;
  ssrLoadModule?: (id: string) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

export interface ViteDevSlot {
  current?: ViteDevHandle;
}

/** Capture in a trusted, immutable build before promoting that same tree. */
export function starterArtifacts() {
  return {
    source: fixtureBuildInputDigest(applicationRoot),
    clients: Object.fromEntries(clientBuilds.map(build => [build.name, build.digest])),
  };
}

function checkCutover(expected: StarterCutover, jobs: ReturnType<typeof resolveStoreMountInput>['storeJobs']) {
  const composition = jobs && normalizeStoreJobsMount(jobs).composition;
  if (!composition || !expected.storeId || !expected.buildId ||
      composition.projection.storeId !== expected.storeId ||
      composition.projection.buildIdentity.buildId !== expected.buildId) {
    throw new Error('starter_cutover_identity_mismatch');
  }
  if (!Array.isArray(expected.requiredJobIds) || !expected.requiredJobIds.length ||
      expected.requiredJobIds.some(id => !composition.jobs.some(job => job.id === id && typeof job.run === 'function'))) {
    throw new Error('starter_cutover_job_missing');
  }
  const actual = starterArtifacts();
  if (actual.source !== expected.artifacts.source || !clientBuilds.length ||
      Object.keys(expected.artifacts.clients).length !== clientBuilds.length ||
      clientBuilds.some(build => expected.artifacts.clients[build.name] !== build.digest)) {
    throw new Error('starter_cutover_artifact_mismatch');
  }
}

/** Names an unexpected failure for the operator's log. A database message can quote buyer data, so only a code-like message is written. */
function unexpectedFailure(url: string | undefined, error: unknown): string {
  const operation = /^\/api\/actions\/([\w.-]{1,200})(?:\?|$)/u.exec(url ?? '')?.[1] ?? 'another request';
  if (!(error instanceof Error)) return `starter_dependency_unavailable: ${operation}, a value that is not an error\n`;
  const { name, message } = error, stack = typeof error.stack === 'string' ? error.stack : '';
  const parts = [operation, /^\w{1,60}$/u.test(name) ? name : 'Error'];
  if ('code' in error && typeof error.code === 'string' && /^\w{1,60}$/u.test(error.code)) parts.push(`code ${error.code}`);
  if (message.length <= 80 && /^[a-z\d]+(?:_[a-z\d]+)+$/iu.test(message)) parts.push(message);
  // The stack repeats the message, which can hold lines that look like a frame. Only the text after it is the stack.
  const start = stack.indexOf(message);
  const frame = start < 0 ? undefined : stack.slice(start + message.length).split('\n')
    .find(line => line.length <= 500 && line.startsWith('    at ') && !/node_modules|node:/u.test(line));
  const place = /([\w.-]{1,80}\.[cm]?[jt]s:\d{1,7}):\d{1,7}\)?$/u.exec(frame ?? '')?.[1];
  if (place) parts.push(`at ${place}`);
  return `starter_dependency_unavailable: ${parts.join(', ')}\n`;
}

export function createApplication(bindings: ApplicationBindings = pendingBindings(), overrideConfig?: StoreConfig, overridePort?: number,
  mode: ApplicationMode = { dataMode: 'preview' }, mount: unknown = ownedStoreMount, viteDevSlot?: ViteDevSlot) {
  const activeConfig = mode.dataMode === 'fixture' ? applyFixtureLiveStock(overrideConfig ?? config) : (overrideConfig ?? config);
  if (overrideConfig) assertConfig(activeConfig);
  const activeBindings = mode.dataMode === 'fixture' ? pendingBindings() : bindings;
  const { operations: mountOperations, providerBindings, providerWebhookRoutes, storeJobs } = resolveStoreMountInput(mount);
  const trialSelected = mode.dataMode === 'database' && activeBindings.localStorefrontTrial === activeConfig;
  if (trialSelected) {
    const refusal = mountedPaymentRefusal(providerBindings, false, 'createApplication');
    if (refusal) throw refusal;
  }
  if (mode.dataMode !== 'fixture' && providerBindings) {
    refuseUnusedProviderSeams({
      fulfillment: Boolean(providerBindings.fulfillmentAdapters?.length),
      email: providerBindings.emailTransport !== undefined,
      invoicing: providerBindings.invoiceProvider !== undefined,
    });
  }
  const configuredRequesterKey = mode.dataMode === 'fixture'
    ? undefined
    : activeBindings.requesterKey ?? providerBindings?.requesterKey;
  const activeRequesterKey = configuredRequesterKey === undefined
    ? undefined
    : checkedRequesterKey(configuredRequesterKey);
  if (mode.dataMode !== 'fixture' && mode.cutover !== undefined) checkCutover(mode.cutover, storeJobs);
  const cronRoutes = storeJobs !== undefined && mode.dataMode !== 'fixture' ? createStarterCronRoutes(storeJobs, activeBindings.admitJob) : [];
  if (activeBindings.paymentWebhook && providerWebhookRoutes.some(route => route.path === activeBindings.paymentWebhook!.path)) {
    throw hostOptionRefusal('starter_store_mount_invalid',
      `providerWebhookRoutes duplicates active webhook ${activeBindings.paymentWebhook.path}.`,
      'A mounted provider webhook path cannot collide with the active payment rail webhook path.',
      'Choose a unique /api/webhooks/<provider> path in owned/host-mount.ts.',
      'Run `npm start` again.');
  }
  if (cronRoutes.some(route => providerWebhookRoutes.some(wh => wh.path === route.path)
    || activeBindings.paymentWebhook?.path === route.path)) {
    throw hostOptionRefusal('starter_store_mount_invalid',
      'storeJobs cron route path collides with a webhook route.',
      'Cron routes cannot share a URL path with webhook routes.',
      'Ensure storeJobs cron paths remain distinct under /api/cron/.',
      'Run `npm start` again.');
  }
  const storeOperations = composeStoreOperations(mountOperations, activeBindings.actions);
  const allowedFrame = mode.dataMode === 'fixture' ? mode.fixture.frameAncestor : undefined;
  const paymentElement = mode.dataMode === 'fixture'
    ? activeBindings.paymentElement
    : (providerBindings?.paymentElement ?? activeBindings.paymentElement);
  const providerCsp = mergePaymentElementCsp(paymentElement?.csp, providerBindings?.csp);
  const modulePath = mode.dataMode === 'fixture' ? fixturePaymentElement : paymentElement?.modulePath;
  if (paymentElement && (typeof modulePath !== 'string' || modulePath === paymentElementPath
    || modulePath.toLowerCase() === fixturePaymentElement || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:m?js)$/u.test(modulePath))) {
    throw hostOptionRefusal('starter_payment_element_module_invalid',
      'The payment form module path is invalid or reserved.',
      'The host needs a same-origin JavaScript asset path for the store-owned module.',
      'Set modulePath in owned/payment-rail.ts to the path of a JavaScript asset under public/.',
      'Start the host again and load the payment form.');
  }
  const baseCsp = addHostPolicy(
    buildContentSecurityPolicy(providerCsp, { allowDataUris: mode.dataMode === 'fixture' }),
    hostPolicy,
  );
  const activeCsp = allowedFrame ? baseCsp.replace("frame-ancestors 'none'", `frame-ancestors ${allowedFrame}`) : baseCsp;
  const activePort = overridePort ?? configuredPort;
  const overridden = overrideConfig || overridePort !== undefined;
  let activeOriginPolicy = overridden ? createOriginPolicy(activeConfig, activePort, undefined, undefined, Boolean(allowedFrame)) : originPolicy;
  const server = createServer((request, response) => {
    void handle(request, response, activeBindings, activeConfig, activeOriginPolicy, activeCsp, mode, trialSelected, storeOperations, modulePath, viteDevSlot?.current, providerWebhookRoutes, cronRoutes, activeRequesterKey).catch((error: unknown) => {
      // Actionable host refusals reach the operator's log; the buyer only sees the dependency code.
      process.stderr.write(error instanceof Error && error.message.startsWith('OPENLUP_E_') ? `${error.message}\n` : unexpectedFailure(request.url, error));
      if (!response.headersSent) sendJson(response, 503, { ok: false, code: 'starter_dependency_unavailable' });
      else response.end();
    });
  });
  if (activePort === 0) server.once('listening', () => {
    const address = server.address();
    if (address && typeof address !== 'string')
      activeOriginPolicy = createOriginPolicy(activeConfig, address.port, overridden ? undefined : origins, overridden ? undefined : options.devOrigin, Boolean(allowedFrame));
  });
  return server;
}

const escapeHtmlText = (v: string) => v.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
const escapeHtmlAttr = (v: string) => escapeHtmlText(v).replace(/"/gu, '&quot;');
const validThemeHex = /^#[0-9a-fA-F]{6}$/u;
const defaultStaffInvitationTtlSeconds = 7 * 24 * 60 * 60;

/** Emit a validated CSS custom-property block for SSR first paint; non-hex tokens are omitted. */
export function buildSsrThemeStyle(theme?: Partial<StoreConfig['theme']>): string {
  if (!theme) return '';
  const entries: readonly [string, unknown][] = [
    ['--ink', theme.ink],
    ['--paper', theme.paper],
    ['--accent', theme.accent],
    ['--accent-ink', theme.accentInk],
    ['--border', theme.border],
  ];
  const declarations = entries
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && validThemeHex.test(entry[1]))
    .map(([name, value]) => `${name}:${value}`)
    .join(';');
  return declarations ? `<style data-openlup-theme>:root{${declarations}}</style>` : '';
}

async function createDefaultStaffBinding(connectionString: string, origin?: string) {
  const { createDirectOperatorIdentityDirectory, createDirectOperatorInvitationStore } = await import('@openlup/platform/identity');
  const directory = createDirectOperatorIdentityDirectory({ connectionString });
  let invitations: ReturnType<typeof createDirectOperatorInvitationStore>;
  try {
    invitations = createDirectOperatorInvitationStore({ connectionString });
  } catch (error) {
    await directory.close().catch(() => undefined);
    throw error;
  }
  return {
    staff: {
      directory,
      invitations,
      redirectTo: origin ? `${origin}/admin` : '/admin',
      ttlSeconds: defaultStaffInvitationTtlSeconds,
    },
    close: async () => { await Promise.allSettled([directory.close(), invitations.close()]); },
  };
}
const noindexPrefixes = ['/account', '/konto', '/admin', '/pl/admin', '/operator'] as const;
const matchesSubtreePrefix = (path: string, prefix: string) => {
  const clean = path.length > 1 ? path.replace(/\/+$/u, '') : path;
  return clean === prefix || clean.startsWith(`${prefix}/`);
};

type SsrRenderFn = (input: { url: string; origin: string; config: StoreConfig; catalogueProducts: readonly StarterCatalogueItem[]; catalogueError: string | null; offersBySku: Readonly<Record<string, readonly ProductOfferFacts[]>> }) =>
  { status: 200 | 404; lang: string; title: string; canonicalUrl: string | null; appHtml: string; jsonLd: string | null; stateJson: string };

/** With `current` a product carries the offers that its page publishes, and the other products only their price and link. Without
 * it the configured prices and quantities stand, as in a preview without a database. */
export function buildSsrOffersBySku(activeConfig: StoreConfig, origin: string, path: string, products: readonly StarterCatalogueItem[],
  current?: CurrentOffers) {
  const { locale } = resolveRoute(path, activeConfig.market);
  const offersBySku: Record<string, readonly PageOffer[]> = {};
  const firstProductBySku = new Map<string, StarterCatalogueItem>();
  for (const product of products) {
    if (!firstProductBySku.has(product.sku)) firstProductBySku.set(product.sku, product);
  }
  for (const product of products) {
    const facts = current?.get(product.sku), { currency } = product.unitPrice;
    const offer = (cart: Cart, unitMinor: number, inStock?: boolean, firstOrderPercent?: number): PageOffer => {
      const price = formatDecimalAmount(toDisplayAmount(unitMinor, currency)), { quantity: units } = cart.lines[0]!;
      return {
        mode: cart.mode, price, priceCurrency: currency,
        url: new URL(selectionEntryPath(locale, cart), origin).href,
        ...(cart.cadenceDays !== null ? { recurringPrice: price, billingDurationDays: cart.cadenceDays } : {}),
        ...(inStock !== undefined ? { availability: inStock ? 'InStock' : 'OutOfStock' } : {}),
        ...(units > 1 && { units }), ...(firstOrderPercent && { firstOrderPercent }),
      } as PageOffer; // Without a stock fact the page does not publish the offer.
    };
    offersBySku[product.sku] = product.permittedPurchaseModes.flatMap(mode => {
      if (facts?.published) {
        const published = facts.published[mode];
        return published ? [offer(published.cart, published.unitMinor, published.inStock, published.firstOrderPercent)] : [];
      }
      // A single-SKU estimate can only resolve this product by its first catalogue match.
      const estimate = smallestCart(activeConfig, firstProductBySku.get(product.sku)!, mode, facts?.unitMinor?.[mode]);
      const unitMinor = facts?.unitMinor ? facts.unitMinor[mode] : estimate.ok ? estimate.quote.lines[0]!.unitMinor : undefined;
      if (!estimate.ok || unitMinor === undefined || current && !facts) return [];
      const units = activeConfig.purchase.stock.quantities[product.sku] ?? Infinity;
      return [offer(estimate.cart, unitMinor, current ? undefined : units >= estimate.cart.lines[0]!.quantity)];
    });
  }
  return offersBySku;
}

class PolicyConfigUnavailableError extends Error {
  constructor(cause: unknown) {
    super('starter_configuration_unavailable', { cause });
  }
}

async function renderOwnedSsrDocument(url: URL, path: string, html: string, origin: string, activeConfig: StoreConfig,
  bindings: ApplicationBindings, viteDev?: ViteDevHandle): Promise<{ status: number; html: string } | undefined> {
  const route = resolveRoute(path, activeConfig.market);
  const clean = path.length > 1 ? path.replace(/\/+$/u, '') : path;
  if (nonSsrOwnedPaths(activeConfig.market).includes(clean)) return undefined;
  let renderer: SsrRenderFn | undefined;
  const ssrSource = ['src', 'entry-server.tsx'].join('/');
  if (viteDev) {
    if (viteDev.ssrLoadModule && existsSync(resolve(viteDev.root, ssrSource))) {
      const mod = await viteDev.ssrLoadModule(`/${ssrSource}`);
      if (typeof mod.renderStorefrontPage === 'function') renderer = mod.renderStorefrontPage as SsrRenderFn;
    }
  } else if (unit) {
    const ssrEntry = new URL('../owned/client/dist-server/entry-server.js', import.meta.url);
    if (existsSync(ssrEntry)) {
      const mod = await import(ssrEntry.href) as { renderStorefrontPage?: SsrRenderFn };
      if (typeof mod.renderStorefrontPage === 'function') renderer = mod.renderStorefrontPage;
    }
  }
  if (!renderer) return undefined;
  const required = activeConfig.purchase.deliveryAlignment;
  if (!required && bindings.resolveBundleCards) activeConfig = await bindings.resolveBundleCards(activeConfig);
  let catalogueProducts: readonly StarterCatalogueItem[] = activeConfig.offer.products, catalogueError: string | null = null;
  let current: CurrentOffers | undefined;
  const publish = bindings.resolvePublishedOffers, variants = url.searchParams.getAll('sku');
  // Only a product page publishes offers, and only those of the variant that it shows.
  const read = publish ? (config: StoreConfig) => publish(config, products => route.key === 'product' && variants.length <= 1
    ? selectCatalogueProduct(products, route.slug ?? '', variants[0] ?? null) : undefined) : (required ? bindings.resolveSaleCatalogue : bindings.resolveCatalogue);
  if (read || required) {
    const resolved = await read?.(activeConfig);
    if (resolved?.ok) {
      catalogueProducts = resolved.value.products;
      if ('offers' in resolved) current = resolved.offers;
    } else {
      catalogueError = 'applicationUnavailable';
      current = new Map();
      if (required) catalogueProducts = [];
    }
  }
  // Restrict the native candidates before the selected card receives its server evidence.
  if (required && bindings.resolveBundleCards) activeConfig = await bindings.resolveBundleCards(activeConfig, catalogueProducts);
  if (bindings.resolvePolicyConfig) {
    try {
      activeConfig = await bindings.resolvePolicyConfig(activeConfig);
    } catch (error) {
      throw new PolicyConfigUnavailableError(error);
    }
  }
  const offersBySku = route.key === 'home' || route.key === 'catalog' || route.key === 'product' || route.key === 'returns' || route.key === 'terms'
    ? buildSsrOffersBySku(activeConfig, origin, path, catalogueProducts, current) : {};
  const rendered = renderer({ url: `${url.pathname}${url.search}`, origin, config: activeConfig, catalogueProducts, catalogueError, offersBySku });
  const themeStyle = buildSsrThemeStyle(activeConfig.theme);
  const headTags = `${themeStyle}${rendered.canonicalUrl ? `<link rel="canonical" href="${escapeHtmlAttr(rendered.canonicalUrl)}">` : ''}${rendered.jsonLd ? `<script type="application/ld+json">${rendered.jsonLd}</script>` : ''}<script type="application/json" data-openlup-ssr>${rendered.stateJson}</script>`;
  const doc = html
    .replace(/<html\b([^>]*)>/iu, (_, attrs: string) => `<html${/\blang=/iu.test(attrs) ? attrs.replace(/\blang=(?:"[^"]*"|'[^']*'|[^\s>]+)/iu, `lang="${escapeHtmlAttr(rendered.lang)}"`) : ` lang="${escapeHtmlAttr(rendered.lang)}"${attrs}`}>`)
    .replace(/<title>[\s\S]*?<\/title>/iu, () => `<title>${escapeHtmlText(rendered.title)}</title>`)
    .replace(/<\/head>/iu, () => `${headTags}</head>`)
    .replace(/<div\b([^>]*\s+id\s*=\s*(?:"root"|'root'|root(?=[\s>]))[^>]*)>\s*<\/div>/iu, (_, attrs: string) => `<div${attrs}>${rendered.appHtml}</div>`);
  return { status: rendered.status, html: doc };
}

/** Label a page of a test store and of the fixture preview. Undefined when a required label has no safe place. */
function labelPage(html: string, config: StoreConfig, path: string, owned: boolean, fixture: boolean): string | undefined {
  const declared = owned ? /<html\b[^>]*\slang\s*=\s*["']?([a-z-]+)/iu.exec(html)?.[1] : undefined;
  const sign = storeSign(config, declared ?? resolveRoute(path, config.market).locale);
  const signed = sign === undefined ? html : addStoreSign(html, sign);
  if (signed === undefined) process.stderr.write(`${hostOptionRefusal('starter_fixture_banner_unplaceable',
    'A page of this test store has no safe place for the test store sign.', 'The host never sends a test store page without the sign.',
    'Build the HTML with an explicit opening body tag.', 'Reload the page.').message}\n`);
  return signed !== undefined && fixture ? addFixtureBanner(signed) : signed;
}

async function admitWebhookRequest(bindings: ApplicationBindings, response: ServerResponse): Promise<boolean> {
  if (!bindings.admitWebhook) return true;
  const admission = await bindings.admitWebhook().catch(() => ({ admitted: false as const, code: 'starter_jobs_held' }));
  if (admission.admitted) return true;
  response.setHeader('Retry-After', '60');
  sendJson(response, 503, { ok: false, code: admission.code });
  return false;
}

async function readWebhookBuffer(request: IncomingMessage, response: ServerResponse): Promise<Buffer | undefined> {
  if (request.method !== 'POST') {
    sendJson(response, 405, { ok: false, code: 'method_not_allowed' });
    return undefined;
  }
  try {
    return Buffer.from(await readRawBody(request as unknown as Parameters<typeof readRawBody>[0]), 'utf8');
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      sendJson(response, 413, { ok: false, code: 'webhook_body_too_large' });
      return undefined;
    }
    sendJson(response, 400, { ok: false, code: 'starter_request_invalid' });
    return undefined;
  }
}

async function handle(request: IncomingMessage, response: ServerResponse, bindings: ApplicationBindings, activeConfig: StoreConfig,
  activeOriginPolicy: ReturnType<typeof createOriginPolicy>, activeCsp: string, mode: ApplicationMode, trialSelected: boolean,
  storeOperations: ReturnType<typeof composeStoreOperations>, modulePath: string | undefined, viteDev?: ViteDevHandle,
  providerWebhookRoutes: readonly ProviderWebhookRoute[] = [],
  cronRoutes: readonly StarterCronRoute[] = [],
  activeRequesterKey?: ApplicationBindings['requesterKey']): Promise<void> {
  // Measured before the body is read or the caller is authenticated; both can wait on the host.
  const receivedAt = performance.now();
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  if (mode.dataMode !== 'fixture' || !mode.fixture.frameAncestor) response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', activeCsp);
  const testStore = storeSign(activeConfig, 'en') !== undefined;
  if (mode.dataMode === 'fixture') response.setHeader('X-OpenLup-Data-Mode', 'fixture');
  if (mode.dataMode === 'fixture' || testStore) response.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const rawUrl = request.url ?? '/';
  const healthUrl = rawUrl.startsWith('/') && !rawUrl.startsWith('//') ? URL.parse(rawUrl, 'http://healthz.invalid') : null;
  if (healthUrl?.origin === 'http://healthz.invalid' && healthUrl.pathname === '/healthz') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.setHeader('Allow', 'GET, HEAD');
      sendJson(response, 405, { ok: false, code: 'method_not_allowed' });
      return;
    }
    const healthy = mode.dataMode === 'database' && bindings.checkHealth
      ? await bindings.checkHealth(2000).catch(() => false)
      : true;
    sendJsonBytes(response, healthy ? 200 : 503, request.method === 'HEAD' ? undefined : JSON.stringify({ ok: healthy }));
    return;
  }
  const hostAdmission = admitHost(activeOriginPolicy, request.rawHeaders);
  if (!hostAdmission.ok) {
    sendJson(response, 403, hostAdmission);
    return;
  }
  const hostOrigin = hostAdmission.origin;
  const parsedUrl = new URL(request.url ?? '/', hostOrigin);
  if (parsedUrl.origin !== hostOrigin) { sendJson(response, 400, { ok: false, code: 'starter_request_invalid' }); return; }
  const customWebhook = providerWebhookRoutes.find(route => route.path === parsedUrl.pathname);
  if (customWebhook) {
    const rawBody = await readWebhookBuffer(request, response);
    if (rawBody === undefined) return;
    if (!await admitWebhookRequest(bindings, response)) return;
    const result = await customWebhook.handle({ rawBody, headers: request.headers, receivedAt: new Date().toISOString() });
    sendJson(response, result.status, result.body ?? { ok: result.status < 400 });
    return;
  }
  if (bindings.paymentWebhook && parsedUrl.pathname === bindings.paymentWebhook.path) {
    const rawBody = await readWebhookBuffer(request, response);
    if (rawBody === undefined) return;
    if (!await admitWebhookRequest(bindings, response)) return;
    const result = await bindings.paymentWebhook.receive({
      rawBody,
      headers: request.headers,
      receivedAt: new Date().toISOString(),
    });
    if (result.responseBody !== undefined) {
      response.statusCode = result.status;
      response.setHeader('Content-Type', result.contentType ?? 'text/plain; charset=utf-8');
      response.end(result.responseBody);
      return;
    }
    sendJson(response, result.status, result.data);
    return;
  }
  const cronRoute = cronRoutes.find(route => route.path === parsedUrl.pathname);
  if (cronRoute) {
    await cronRoute.handle(request, response);
    return;
  }
  const admission = admitRequest(activeOriginPolicy, request.method ?? '', request.rawHeaders);
  if (!admission.ok) {
    sendJson(response, 403, parsedUrl.pathname.startsWith(storefrontV1Root) ? { ...admission, docs: trialGuide,
      fix: 'Use a same-origin JSON POST with cookies, Content-Type application/json and X-Starter-Request: 1.' } : admission);
    return;
  }
  const origin = admission.origin;
  const url = new URL(request.url ?? '/', origin);
  if (url.origin !== origin) { sendJson(response, 400, { ok: false, code: 'starter_request_invalid' }); return; }
  if (mode.dataMode === 'fixture' && await mode.fixture.route(request, response, url)) return;
  if (url.pathname === paymentElementPath && request.method === 'GET') {
    response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
    response.end(modulePath ? `export { paymentElement } from ${JSON.stringify(modulePath)};\n`
      : 'export const paymentElement = undefined;\n');
    return;
  }
  if (url.pathname === '/api/config' && request.method === 'GET') {
    const activeAuthHandlers = mode.dataMode === 'fixture'
      ? mode.fixture.selection(request, origin).bindings.authHandlers
      : bindings.authHandlers;
    const capabilities = activeAuthHandlers?.capabilities;
    let config = bindings.resolveBundleCards ? await bindings.resolveBundleCards(activeConfig) : activeConfig;
    if (bindings.resolvePolicyConfig) {
      try {
        config = await bindings.resolvePolicyConfig(config);
      } catch {
        sendJson(response, 503, { ok: false, code: 'starter_configuration_unavailable' });
        return;
      }
    }
    sendJson(response, 200, { config, artifact: { kind: 'local-candidate', setVersion: null, verified: false },
      ...(unit && unit.paths !== 'all' ? { ownedClientPaths: unit.paths } : {}),
      ...(bindings.actions['account.cart'] ? { accountCart: true } : {}),
      ...(unit && bindings.sandboxPayments ? { sandboxPayments: true } : {}),
      ...(capabilities ? { capabilities } : {}) });
    return;
  }
  if (url.pathname.startsWith('/api/auth/')) {
    const activeAuthHandlers = mode.dataMode === 'fixture'
      ? mode.fixture.selection(request, origin).bindings.authHandlers
      : bindings.authHandlers;
    if (await handleAuthHttpRequest(request, response, url, activeAuthHandlers,
      { padMs: mode.dataMode === 'fixture' ? 0 : activeConfig.purchase.responseFloorMs, requesterKey: activeRequesterKey })) return;
  }
  if (url.pathname.startsWith('/api/actions/')) {
    if (request.method !== 'POST') { sendJson(response, 405, { ok: false, code: 'method_not_allowed' }); return; }
    const versioned = url.pathname.startsWith(storefrontV1Root);
    const operation = versioned ? url.pathname.slice(storefrontV1Root.length) : url.pathname.slice('/api/actions/'.length);
    const selected = versioned && trialAction(operation) ? operation : undefined;
    if ((versioned && (!selected || !trialSelected || mode.dataMode !== 'database' || !testStore || !trialAvailable(bindings, activeConfig)))
      || !isOperation(operation) || (isStoreOperation(operation) && !storeOperations.has(operation))) {
      sendJson(response, 404, { ok: false, code: 'starter_operation_unknown',
        fix: versioned ? 'Check v1 application.status on the local trial host. Stop if the version or operation is unavailable.'
          : 'Choose a supported action name from the installed starter’s operation list.',
        docs: versioned ? trialGuide : actionAdmissionDocs });
      return;
    }
    const commandKey = request.headers['idempotency-key'];
    if (selected && !z.uuidv4().safeParse(commandKey).success) {
      sendJson(response, 400, { ok: false, code: 'starter_command_identity_required',
        fix: 'Supply an Idempotency-Key in UUIDv4 format. Reuse the original key for the same intent. Stop if it is lost.',
        docs: trialGuide });
      return;
    }
    if (typeof commandKey !== 'string' || !/^[a-zA-Z0-9-]{16,100}$/.test(commandKey)) {
      sendJson(response, 400, { ok: false, code: 'starter_command_identity_required',
        fix: 'Supply an Idempotency-Key of 16–100 ASCII letters, digits or hyphens, and reuse it for the same intent.',
        docs: actionAdmissionDocs }); return;
    }
    let input: unknown;
    try {
      input = await body(request, operation === 'checkout.create' ? 96 * 1024 : maxBodyBytes);
    } catch (error) {
      if (error instanceof Error && error.message === 'starter_request_too_large') {
        sendJson(response, 413, { ok: false, code: 'starter_request_too_large' });
        return;
      }
      throw error;
    }
    if (!isRecord(input)) {
      sendJson(response, 400, { ok: false, code: 'starter_input_invalid',
        fix: selected ? 'Send a JSON object matching the v1 operation input.'
          : 'Send a JSON object matching the operation input. Refer to the operation types for mapped actions.',
        docs: selected ? trialGuide : actionAdmissionDocs }); return;
    }
    if (selected && !inputs[selected].safeParse(input).success) {
      sendJson(response, 400, { ok: false, code: 'starter_input_invalid', fix: inputFix[selected], docs: trialGuide });
      return;
    }
    if (selected === 'checkout.create' && !trialScope.safeParse(request.headers[checkoutScopeHeader]).success) {
      sendJson(response, 400, { ok: false, code: 'starter_input_invalid',
        fix: `Send the accepted quote’s original checkoutScope in the ${checkoutScopeHeader} header. Keep the original key.`,
        docs: trialGuide });
      return;
    }
    const ownedInput = mode.dataMode === 'fixture' && isStoreOperation(operation) ? storeOperations.parseSchemaInput(operation, input) : undefined;
    if (ownedInput && !ownedInput.ok) {
      sendJson(response, ownedInput.status, ownedInput);
      return;
    }
    const fixture = mode.dataMode === 'fixture' ? mode.fixture.selection(request, origin) : undefined;
    const activeBindings = fixture?.bindings ?? bindings;
    const publicActor = (name: typeof operation) => {
      const binding = name === 'storefront.catalogue' ? activeBindings.authenticate.publicCatalogue
        : name === 'acquisition.submit' ? activeBindings.authenticate.publicAcquisition : undefined;
      return binding && !isStoreOperation(name) && binding.action === activeBindings.actions[name]
        ? binding.requester(request) : undefined;
    };
    let actionCookie: string | undefined;
    const ownedResult = isStoreOperation(operation) ? storeOperations.resultSchema(operation) : undefined;
    const sendActionSuccess = (result: Extract<ActionResult, { ok: true }>, actor?: ActionContext['actor']) => {
      if (response.writableEnded) return;
      const quoteCanScope = fixture?.hasCheckoutSession ?? Boolean(activeBindings.actions['offer.validate']);
      const prepared = selected === 'application.status'
        ? prepareWireSuccess(operation, result, () => trialStatus)
        : isStoreOperation(operation)
        ? prepareWireSuccess(operation, result, () => ownedResult!)
        : prepareActionSuccess(operation, result, input, quoteCanScope, actor && { commandKey, actor });
      if (!prepared.ok) {
        sendJson(response, 503, prepared.refusal);
        return;
      }
      let bytes = prepared.bytes;
      if (selected && selected !== 'application.status') {
        const projected = values[selected].safeParse(prepared.wire.value);
        if (!projected.success) {
          sendJson(response, 503, malformedEnvelopeResponse(operation));
          return;
        }
        bytes = JSON.stringify({ ...prepared.wire, value: projected.data });
      }
      if (actionCookie !== undefined) response.setHeader('Set-Cookie', actionCookie);
      sendJsonBytes(response, 200, bytes);
    };
    if (operation === 'application.status') {
      const invalid = validateActionInput(operation, input);
      if (invalid) {
        sendJson(response, invalid.status ?? 400, invalid);
        return;
      }
      if (selected) {
        const buyer = await activeBindings.authenticate(request);
        sendActionSuccess({ ok: true, value: discovery(activeConfig, activeBindings, buyer, publicActor('storefront.catalogue') ?? buyer) });
        return;
      }
      sendActionSuccess({ ok: true, value: {
        artifact: 'local-candidate', installation: 'unknown', risk: 'off', dataMode: mode.dataMode,
        configuration: activeConfig.id,
        clients: clientBuilds.map(({ name, digest }) => ({ name, digest })),
        bindings: [
          ...operations.map(name => ({ operation: name, declared: true,
            bound: actionBound(activeBindings, name), checked: false })),
          ...storeOperations.names.map(name => ({ operation: name, declared: true, bound: true, checked: false, path: storeMountPath })),
        ],
      } });
      return;
    }
    const actor = publicActor(operation) ?? await activeBindings.authenticate(request);
    const scope = request.headers[checkoutScopeHeader];
    const checkedOperation = !isStoreOperation(operation) || ownedResult !== undefined;
    const context: ActionContext = { actor, commandKey, receivedAt, config: activeConfig,
      ...(operation === 'checkout.create' && typeof scope === 'string' ? { checkoutScope: scope } : {}),
      ...(request.headers.cookie ? { requestCookie: request.headers.cookie } : {}),
      setCookie: cookie => { actionCookie = cookie; },
      accept: async () => {
        const accepted = { ok: true, value: { accepted: true } } as const;
        if (checkedOperation) sendActionSuccess(accepted);
        else if (!response.writableEnded) {
          if (actionCookie !== undefined) response.setHeader('Set-Cookie', actionCookie);
          sendJson(response, 200, accepted);
        }
      } };
    if (isStoreOperation(operation) && mode.dataMode !== 'database' && !Object.hasOwn(actor, 'requesterKey')) {
      const peer = (activeRequesterKey ?? requesterKeyFor)(request);
      if (peer !== undefined) context.actor = { ...actor, requesterKey: peer };
    }
    const result = isStoreOperation(operation)
      ? await storeOperations.dispatch(operation, input, context, activeBindings, fixture?.state, ownedInput)
      : await dispatchAction(activeBindings, operation, input, context);
    if (!response.writableEnded) {
      if (!checkedOperation) {
        try {
          const status = result.ok ? 200 : result.status ?? 409;
          const bytes = JSON.stringify(result);
          if (actionCookie !== undefined && !isHostFailure(result)) {
            response.setHeader('Set-Cookie', actionCookie);
          }
          sendJsonBytes(response, status, bytes);
        } catch {
          sendJson(response, 503, malformedEnvelopeResponse(operation));
        }
        return;
      }
      const envelope = inspectActionEnvelope(result);
      if (envelope.kind === 'success') {
        sendActionSuccess(envelope.result, context.actor);
      } else if (envelope.kind === 'refusal') {
        const prepared = prepareWireRefusal(operation, envelope.result);
        if (prepared.ok) sendJsonBytes(response, prepared.status, prepared.bytes);
        else sendJson(response, 503, prepared);
      } else {
        sendJson(response, 503, malformedEnvelopeResponse(operation));
      }
    }
    return;
  }
  if (url.pathname.startsWith('/api/')) { sendJson(response, 404, { ok: false, code: 'starter_route_unknown' }); return; }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    sendJson(response, 405, { ok: false, code: 'method_not_allowed' }); return;
  }
  let path: string;
  try { path = decodeURIComponent(url.pathname); }
  catch { sendJson(response, 400, { ok: false, code: 'starter_path_invalid' }); return; }
  if (path.includes('\\') || path.includes('\0') || path.split('/').some(part => part === '.' || part === '..')) {
    sendJson(response, 403, { ok: false, code: 'starter_path_invalid' }); return;
  }

  const isFixtureAsset = path.toLowerCase() === fixturePaymentElement;
  if (noindexPrefixes.some(prefix => matchesSubtreePrefix(path, prefix))) {
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }
  const ownedSourcePrefix = ['', 'src', ''].join('/');
  const isStaticAssetRequest = (candidatePath: string, urlPath: string) =>
    urlPath.startsWith('/assets/')
    || matchesClientPrefix(urlPath, '/_owned-client/assets')
    || staticAssetExtensions.has(extname(candidatePath).toLowerCase());
  const isModuleOrAssetRequest = (candidatePath: string, urlPath: string) =>
    isStaticAssetRequest(candidatePath, urlPath)
    || moduleSourceExtensions.has(extname(candidatePath).toLowerCase())
    || urlPath.startsWith('/@')
    || urlPath.startsWith('/node_modules/')
    || urlPath.startsWith('/client/')
    || urlPath.startsWith(ownedSourcePrefix)
    || request.headers['sec-fetch-dest'] === 'script';
  const cleanPath = path.length > 1 ? path.replace(/\/+$/u, '') : path;
  const isKnownNonSsrRoute = nonSsrOwnedPaths(activeConfig.market).includes(cleanPath);
  const ownedUnknownFallback = Boolean(unit && !isFixtureAsset && !isKnownNonSsrRoute
    && resolveRoute(path, activeConfig.market).key === 'notFound'
    && !isModuleOrAssetRequest(path, path));
  const name = modulePath === path && !isFixtureAsset && unit ? 'managed' : ownedUnknownFallback ? 'owned' : clientForPath(unit, path);
  const build = clientBuilds.find(item => item.name === name);
  const directory = build?.root ?? managedRoot;
  if (isFixtureAsset && mode.dataMode !== 'fixture') {
    sendJson(response, 404, { ok: false, code: 'starter_asset_unavailable' });
    return;
  }
  const isViteRoute = viteDev && !isFixtureAsset
    && (path.startsWith('/@') || path.startsWith(ownedSourcePrefix) || path.startsWith('/node_modules/') || !unit || name === 'owned');
  if (isViteRoute) {
    const unhandled = await new Promise<boolean>((resolveNext, rejectNext) => {
      let settled = false;
      const onFinish = () => settle(false);
      const onClose = () => settle(false);
      const cleanup = () => { response.off('finish', onFinish); response.off('close', onClose); };
      const settle = (value: boolean) => { if (!settled) { settled = true; cleanup(); resolveNext(value); } };
      response.once('finish', onFinish);
      response.once('close', onClose);
      viteDev.middlewares(request, response, err => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) rejectNext(err);
        else resolveNext(!response.writableEnded);
      });
    });
    if (!unhandled || response.writableEnded) return;
    if (isModuleOrAssetRequest(path, path) && path !== '/index.html') {
      sendJson(response, 404, { ok: false, code: 'starter_asset_unavailable' });
      return;
    }
    const indexHtml = resolve(viteDev.root, 'index.html');
    const rawHtml = await readFile(indexHtml, 'utf8').catch(() => undefined);
    if (rawHtml === undefined) {
      sendJson(response, 404, { ok: false, code: 'starter_asset_unavailable' });
      return;
    }
    const transformed = await viteDev.transformIndexHtml(`${url.pathname}${url.search}`, rawHtml);
    let ssr: { status: number; html: string } | undefined;
    try {
      ssr = name === 'owned' ? await renderOwnedSsrDocument(url, path, transformed, hostOrigin, activeConfig, bindings, viteDev) : undefined;
    } catch (error) {
      if (error instanceof PolicyConfigUnavailableError) {
        sendJson(response, 503, { ok: false, code: 'starter_configuration_unavailable' });
        return;
      }
      throw error;
    }
    const htmlSource = ssr?.html ?? transformed;
    const bytes = labelPage(htmlSource, activeConfig, path, name === 'owned', mode.dataMode === 'fixture');
    if (bytes === undefined) {
      sendJson(response, 500, { ok: false, code: 'starter_fixture_banner_unplaceable' });
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.statusCode = ssr?.status ?? 200;
    response.end(request.method === 'HEAD' ? undefined : bytes);
    return;
  }
  const assetRoot = isFixtureAsset ? fixturePaymentRoot : directory;
  const candidate = isFixtureAsset ? fixturePaymentFile : clientAssetCandidate(path, directory, name === 'owned');
  if (candidate === undefined) { sendJson(response, 403, { ok: false, code: 'starter_path_invalid' }); return; }
  let target = candidate;
  let resolvedAsset = await realpath(candidate).catch(() => undefined);
  if (resolvedAsset !== undefined && !isWithin(assetRoot, resolvedAsset)) {
    sendJson(response, 403, { ok: false, code: 'starter_path_invalid' }); return;
  }
  const assetInfo = resolvedAsset ? await stat(resolvedAsset).catch(() => undefined) : undefined;
  if (!assetInfo?.isFile()) {
    if (isFixtureAsset || isModuleOrAssetRequest(candidate, path)) {
      sendJson(response, 404, { ok: false, code: 'starter_asset_unavailable' }); return;
    }
    target = resolve(directory, 'index.html');
    resolvedAsset = await realpath(target).catch(() => undefined);
    if (!resolvedAsset || !isWithin(assetRoot, resolvedAsset)) {
      sendJson(response, resolvedAsset ? 403 : 404, { ok: false, code: resolvedAsset ? 'starter_path_invalid' : 'starter_asset_unavailable' });
      return;
    }
  }
  if (!resolvedAsset) {
    sendJson(response, 404, { ok: false, code: 'starter_asset_unavailable' });
    return;
  }
  try {
    let statusCode = 200;
    let bytes: string | Buffer | undefined;
    if (extname(target) === '.html' || (testStore && extname(target).toLowerCase() === '.html')) {
      const rawHtml = await readFile(resolvedAsset, 'utf8');
      const ssr = name === 'owned' && !isFixtureAsset ? await renderOwnedSsrDocument(url, path, rawHtml, hostOrigin, activeConfig, bindings) : undefined;
      if (ssr) statusCode = ssr.status;
      else if (!options.staticRoot && !isFixtureAsset && target !== candidate
        && resolveRoute(path, activeConfig.market).key === 'notFound'
        && !isKnownNonSsrRoute) statusCode = 404;
      const htmlSource = ssr?.html ?? rawHtml;
      bytes = labelPage(htmlSource, activeConfig, path, name === 'owned', mode.dataMode === 'fixture');
    } else {
      bytes = await readFile(resolvedAsset);
    }
    if (bytes === undefined) {
      sendJson(response, 500, { ok: false, code: 'starter_fixture_banner_unplaceable' }); return;
    }
    response.setHeader('Content-Type', contentTypes[extname(target).toLowerCase()] ?? 'application/octet-stream');
    if (build && !isFixtureAsset) response.setHeader(clientBuildHeader, `${build.name}:${build.digest}`);
    response.statusCode = statusCode;
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch (error) {
    if (error instanceof PolicyConfigUnavailableError) {
      sendJson(response, 503, { ok: false, code: 'starter_configuration_unavailable' });
      return;
    }
    sendJson(response, 404, { ok: false, code: 'starter_asset_unavailable' });
  }
}

async function body(request: IncomingMessage, limit = maxBodyBytes): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > limit) throw new Error('starter_request_too_large');
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return null; }
}

function sendJsonBytes(response: ServerResponse, status: number, bytes: string | undefined): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(bytes);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  sendJsonBytes(response, status, JSON.stringify(value));
}

export type ViteDevAttach = (context: {
  server: ReturnType<typeof createServer>;
  allowedHosts: string[];
  unit: ReturnType<typeof readClientUnit>;
  applicationRoot: string;
}) => Promise<ViteDevHandle>;

const managedCutover = z.object({
  configuration: z.literal(config.id),
  storeId: z.string().min(1),
  buildId: z.string().min(1),
  requiredJobIds: z.array(z.string().min(1)).min(1),
  artifacts: z.object({ source: z.string().min(1), clients: z.record(z.string(), z.string().min(1)) }),
});

async function readManagedCutover(file: string): Promise<StarterCutover> {
  await assertPrivateHostFiles([file]);
  try {
    return managedCutover.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    throw hostOptionRefusal('starter_cutover_record_invalid', 'The approved record is unavailable or invalid for this configuration.',
      'The host needs the release record from the approved immutable build.',
      'Mount the matching read-only record outside all client outputs.', 'Restart with --managed-cutover-file.');
  }
}

export async function startHostApplication(attachViteDev?: ViteDevAttach) {
  if (!isCliHostInvocation) {
    unit = readClientUnit();
    if (unit && options.staticRoot) throw clientRefusal('starter_client_static_root_conflict', 'Both host.client and --static-root select a build.',
      'The host needs one source of client routing.', 'Remove --static-root to use the declared client.');
    try {
      clientBuilds = await inspectClientBuilds(defaultStaticRoot, unit, options.staticRoot);
    } catch (error) {
      if (!attachViteDev || Boolean(options.staticRoot) || (error as { code?: string })?.code !== 'starter_static_root_invalid') throw error;
      clientBuilds = [];
    }
    managedRoot = clientBuilds.find(build => build.name === 'managed')?.root ?? defaultStaticRoot;
  }
  const cutover = options.managedCutoverFile ? await readManagedCutover(options.managedCutoverFile) : undefined;
  if (cutover) {
    if (attachViteDev) throw new Error('starter_cutover_database_required');
    checkCutover(cutover, ownedStoreMount.storeJobs);
  }
  const started = performance.now();
  let bindings = pendingBindings();
  let mode: ApplicationMode;
  let startWorker: ((publicOrigin: string) => ReturnType<typeof superviseWorker>) | undefined;
  let worker: ReturnType<typeof superviseWorker> | undefined;
  if (options.dataMode === 'fixture') {
    const { createFixtureHost } = await import('./fixture-mode.ts');
    mode = { dataMode: 'fixture', fixture: await createFixtureHost(applyFixtureLiveStock(config), options.fixtureDefaultState, undefined,
      { ...(frameAncestor ? { frameAncestor } : {}), separateOriginCookies: origins.length > 1 || Boolean(options.devOrigin) }) };
  } else {
    const publicationPasswordFile = options.cataloguePublicationPasswordFile;
    await assertPrivateHostFiles([options.quoteAcceptanceKeyFile, portableEnv.dataDir, resolve(portableEnv.dataDir, 'quote-acceptance-keyring.json'),
      resolve(portableEnv.dataDir, 'captured-messages'), publicationPasswordFile, runtimeMounted() ? runtimeTarget : undefined]);
    const publicationPassword = publicationPasswordFile
      ? (await readFile(publicationPasswordFile, 'utf8').catch(() => { throw new Error('starter_catalogue_publication_password_missing'); })).trim()
      : portableEnv.publicationPassword;
    const connectionString = options.databaseUrlFile === undefined
      ? runtimeConnectionString(options.databaseUrl ?? portableEnv.databaseUrl) : await readDatabaseUrl(options.databaseUrlFile);
    if (cutover && !connectionString) throw new Error('starter_cutover_database_required');
    if (connectionString) {
      await assertStoreDatabaseUrl(connectionString, config).catch((error: unknown) => {
        // Keep the publication login as the first reported failure of an unreachable database.
        if (publicationPassword === undefined || isInstallationRefusal(error)) throw error;
        throw new Error('starter_catalogue_publication_login_invalid');
      });
      const { assertNoMountedPayment, composeNativeBindings, loadOwnedTaxQuoteAdapter } = await import('./native-composition.ts');
      const slot = ownedStoreMount.providerBindings;
      await assertNoMountedPayment(config, async () => slot);
      const resolvedTrustedProxy = portableEnv.trustedProxy === 'gateway' ? containerTrustedProxy(portableEnv.trustedProxy) : portableEnv.trustedProxy;
      const requesterKey = hostRequesterKey(resolvedTrustedProxy, slot?.requesterKey);
      const configuredTaxAdapter = (slot?.taxAdapter as Awaited<ReturnType<typeof loadOwnedTaxQuoteAdapter>>)
        ?? (typeof loadOwnedTaxQuoteAdapter === 'function' ? await loadOwnedTaxQuoteAdapter() : undefined);
      const needsExclusiveTaxBridge = config.purchase.taxBasis === 'tax_exclusive' && Boolean(config.purchase.taxExclusive);
      let resolvedTaxBindingOption: Record<string, unknown> = {};
      if (configuredTaxAdapter) {
        resolvedTaxBindingOption = needsExclusiveTaxBridge
          ? { taxLifecycle: (await import('./us-exclusive-tax.ts')).createUsTaxLifecycleBridge({ config, adapter: configuredTaxAdapter }) }
          : { taxAdapter: configuredTaxAdapter };
      } else if (needsExclusiveTaxBridge) {
        const { createUsTaxLifecycleBridge, usesExplicitLocalTestTaxTable } = await import('./us-exclusive-tax.ts');
        if (usesExplicitLocalTestTaxTable(config)) resolvedTaxBindingOption = { taxLifecycle: createUsTaxLifecycleBridge({ config }) };
      }
      const slotOptions: Record<string, unknown> = {};
      if (slot?.savedCartPool !== undefined) slotOptions.savedCartPool = slot.savedCartPool;
      if (slot?.paymentAdapter !== undefined) slotOptions.paymentAdapter = slot.paymentAdapter;
      if (slot?.paymentRailMode !== undefined) slotOptions.paymentRailMode = slot.paymentRailMode;
      if (slot?.paymentElement !== undefined) slotOptions.paymentElement = slot.paymentElement;
      if (slot?.fulfillmentAdapters !== undefined) slotOptions.fulfillmentAdapters = slot.fulfillmentAdapters;
      if (slot?.emailTransport !== undefined) slotOptions.emailTransport = slot.emailTransport;
      if (slot?.invoiceProvider !== undefined) slotOptions.invoiceProvider = slot.invoiceProvider;
      if (slot?.decideReturnStock !== undefined) slotOptions.decideReturnStock = slot.decideReturnStock;
      const staffOrigin = origins[0]?.origin ?? (configuredPort > 0 ? `http://127.0.0.1:${configuredPort}` : undefined);
      const defaultStaff = await createDefaultStaffBinding(connectionString, staffOrigin);
      slotOptions.staff = defaultStaff.staff;
      const quoteKeyring = options.quoteAcceptanceKeyFile ? await readQuoteAcceptanceKeyring(options.quoteAcceptanceKeyFile)
        : portableEnv.quoteAcceptanceKeyring ?? await (await import('./quote-secret.ts')).resolvePersistedQuoteKeyring?.(portableEnv.dataDir, portableEnv.explicitDataDir);
      try {
        bindings = await composeNativeBindings(connectionString, originPolicy, config, quoteKeyring, publicationPassword, {
          readinessJobs: true, ...(requesterKey ? { requesterKey } : {}),
          ...(portableEnv.explicitDataDir ? { captureDirectory: resolve(portableEnv.dataDir, 'captured-messages') } : {}),
          ...(portableEnv.otpSecret ? { otpSecret: portableEnv.otpSecret } : {}),
          ...(portableEnv.oauthCookieSecret ? { oauthCookieSecret: portableEnv.oauthCookieSecret } : {}), ...slotOptions, ...resolvedTaxBindingOption });
      } catch (error) {
        await defaultStaff.close();
        throw error;
      }
      const closeBindings = bindings.close.bind(bindings);
      bindings.close = async () => {
        await Promise.allSettled([closeBindings(), defaultStaff.close()]);
      };
      bindings.requesterKey = requesterKey;
    }
    if (connectionString && options.worker) {
      startWorker = publicOrigin => superviseWorker({ connectionString, configuration: config.id, publicOrigin });
    }
    mode = { dataMode: connectionString ? 'database' : 'preview', ...(cutover ? { cutover } : {}) };
  }
  const viteDevSlot: ViteDevSlot | undefined = attachViteDev ? {} : undefined;
  let server: ReturnType<typeof createApplication>;
  try {
    server = createApplication(bindings, undefined, undefined, mode, ownedStoreMount, viteDevSlot);
    if (attachViteDev && viteDevSlot) {
      const allowedHosts = origins.length ? [...new Set(origins.map(origin => origin.hostname))] : ['127.0.0.1', 'localhost'];
      viteDevSlot.current = await attachViteDev({ server, allowedHosts, unit, applicationRoot });
    }
  } catch (error) {
    await bindings.close();
    throw error;
  }
  server.requestTimeout = 25000;
  server.headersTimeout = 10000;
  // Report a listen failure such as EADDRINUSE explicitly; without a handler this host could exit 0 silently.
  server.once('error', error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
  server.listen(configuredPort, host, () => {
    const address = server.address();
    const port = address && typeof address !== 'string' ? address.port : configuredPort;
    // The jobs get the origin that this host uses itself.
    worker = startWorker?.(origins[0]?.origin ?? `http://127.0.0.1:${port}`);
    const addresses = options.publicOrigins ? origins.map(origin => origin.origin).join(', ') : `http://127.0.0.1:${port}`;
    if (mode.dataMode === 'fixture') {
      if (configuredPort === 0) process.stdout.write(`storefront proof phase host: ${Math.round(performance.now() - started)} ms\n`);
      process.stdout.write(`Fixture states: http://127.0.0.1:${port}/api/fixtures/states\n`);
    }
    process.stdout.write(`${mode.dataMode === 'fixture' ? 'Fixture preview' : 'Neutral store local candidate'}: ${addresses}\n`);
  });
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    const hasViteDev = Boolean(viteDevSlot?.current);
    const finishClose = () => {
      const workerStopped = worker?.stop();
      server.close(() => { void Promise.allSettled([workerStopped, bindings.close()]).then(() => { process.exitCode = 0; }); });
      server.closeIdleConnections();
      if (hasViteDev) server.closeAllConnections();
    };
    if (viteDevSlot?.current) void viteDevSlot.current.close().finally(finishClose);
    else finishClose();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return { server, stop };
}

if (process.argv[1] && canonicalEntryPath(process.argv[1]) === hostModulePath) {
  await startHostApplication();
}
