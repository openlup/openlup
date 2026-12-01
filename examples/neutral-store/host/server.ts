import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertConfig, parseHostArguments, type StoreConfig } from '../shared/config.ts';
import { hostPortFix, starterDiagnosticCode } from '../shared/refusals.ts';
import { readQuoteAcceptanceKeyring } from './quote-secret.ts';
import { runtimeConnectionString } from './runtime-database.ts';
import { isOperation, operations } from '../shared/api.ts';
import { isRecord } from '../shared/offer.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { dispatchAction, pendingBindings, type ApplicationBindings } from './bindings.ts';
import { createOriginPolicy, admitRequest } from './origin-policy.ts';

const staticRoot = resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const hostOptionFlags = new Set([
  '--configuration', '--port', '--listen', '--database-url',
  '--quote-acceptance-key-file', '--catalogue-publication-password-file',
]);
const rawHostArgs = process.argv.slice(2);
const isCliHostInvocation = Boolean(process.argv[1]
  && (process.argv[1] === '-' || resolve(process.argv[1]) === fileURLToPath(import.meta.url)));
const hasHostFlags = rawHostArgs.length > 0 && hostOptionFlags.has(rawHostArgs[0]!);
let options: ReturnType<typeof parseHostArguments>;
try {
  options = parseHostArguments(isCliHostInvocation || hasHostFlags ? rawHostArgs : []);
} catch (error) {
  if (starterDiagnosticCode(error) !== 'starter_port_invalid') throw error;
  process.stderr.write(`starter_port_invalid\nFix: ${hostPortFix}\n`);
  process.exit(1);
}
const config = selectConfiguration(options.configuration);
assertConfig(config);
const configuredPort = options.port;
// Listening on the container bridge is an explicit argument; Compose publishes loopback only.
const host = options.listen;
const originPolicy = createOriginPolicy(config, configuredPort);
const maxBodyBytes = 64 * 1024;
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.png': 'image/png', '.ico': 'image/x-icon',
};

export function createApplication(bindings: ApplicationBindings = pendingBindings(), overrideConfig?: StoreConfig, overridePort?: number) {
  const activeConfig = overrideConfig ?? config;
  if (overrideConfig) assertConfig(activeConfig);
  const activePort = overridePort ?? configuredPort;
  const activeOriginPolicy = overrideConfig || overridePort !== undefined ? createOriginPolicy(activeConfig, activePort) : originPolicy;
  return createServer((request, response) => {
    void handle(request, response, bindings, activeConfig, activeOriginPolicy).catch((error: unknown) => {
      // Actionable host refusals reach the operator's log; the buyer only sees the dependency code.
      if (error instanceof Error && error.message.startsWith('OPENLUP_E_')) process.stderr.write(`${error.message}\n`);
      if (!response.headersSent) sendJson(response, 503, { ok: false, code: 'starter_dependency_unavailable' });
      else response.end();
    });
  });
}

async function handle(request: IncomingMessage, response: ServerResponse, bindings: ApplicationBindings, activeConfig: StoreConfig = config, activeOriginPolicy = originPolicy): Promise<void> {
  // Measured before the body is read or the caller is authenticated; both can wait on the host.
  const receivedAt = performance.now();
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  const admission = admitRequest(activeOriginPolicy, request.method ?? '', request.rawHeaders);
  if (!admission.ok) {
    sendJson(response, 403, { ok: false, code: admission.code });
    return;
  }
  const origin = admission.origin;
  const url = new URL(request.url ?? '/', origin);
  if (url.origin !== origin) { sendJson(response, 400, { ok: false, code: 'starter_request_invalid' }); return; }
  if (url.pathname === '/api/config' && request.method === 'GET') {
    sendJson(response, 200, { config: activeConfig, artifact: { kind: 'local-candidate', setVersion: null, verified: false } });
    return;
  }
  if (url.pathname.startsWith('/api/actions/')) {
    if (request.method !== 'POST') { sendJson(response, 405, { ok: false, code: 'method_not_allowed' }); return; }
    const operation = url.pathname.slice('/api/actions/'.length);
    if (!isOperation(operation)) { sendJson(response, 404, { ok: false, code: 'starter_operation_unknown' }); return; }
    const commandKey = request.headers['idempotency-key'];
    if (typeof commandKey !== 'string' || !/^[a-zA-Z0-9-]{16,100}$/.test(commandKey)) {
      sendJson(response, 400, { ok: false, code: 'starter_command_identity_required' }); return;
    }
    const input = await body(request);
    if (!isRecord(input)) { sendJson(response, 400, { ok: false, code: 'starter_input_invalid' }); return; }
    if (operation === 'application.status') {
      sendJson(response, 200, { ok: true, value: {
        artifact: 'local-candidate', installation: 'unknown', risk: 'off',
        bindings: operations.map(name => ({ operation: name, declared: true,
          bound: name === 'offer.validate' || name === 'application.status' || Boolean(bindings.actions[name]), checked: false })),
      } });
      return;
    }
    const actor = await bindings.authenticate(request);
    const result = await dispatchAction(bindings, operation, input, { actor, commandKey, receivedAt, config: activeConfig, ...(request.headers.cookie ? { requestCookie: request.headers.cookie } : {}),
      setCookie: cookie => response.setHeader('Set-Cookie', cookie),
      accept: async () => { sendJson(response, 200, { ok: true, value: { accepted: true } }); } });
    if (!response.writableEnded) sendJson(response, result.ok ? 200 : result.status ?? 409, result);
    return;
  }
  if (url.pathname.startsWith('/api/')) { sendJson(response, 404, { ok: false, code: 'starter_route_unknown' }); return; }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    sendJson(response, 405, { ok: false, code: 'method_not_allowed' }); return;
  }
  let path: string;
  try { path = decodeURIComponent(url.pathname); }
  catch { sendJson(response, 400, { ok: false, code: 'starter_path_invalid' }); return; }
  const candidate = resolve(staticRoot, `.${path}`);
  if (!candidate.startsWith(staticRoot + sep) && candidate !== resolve(staticRoot)) {
    sendJson(response, 403, { ok: false, code: 'starter_path_invalid' }); return;
  }
  const extension = extname(candidate);
  const target = extension ? candidate : resolve(staticRoot, 'index.html');
  try {
    const bytes = await readFile(target);
    response.setHeader('Content-Type', contentTypes[extname(target)] ?? 'application/octet-stream');
    response.statusCode = 200;
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch {
    sendJson(response, 404, { ok: false, code: 'starter_asset_unavailable' });
  }
}

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > maxBodyBytes) throw new Error('starter_request_too_large');
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return null; }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(value));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const publicationPasswordFile = options.cataloguePublicationPasswordFile;
  const publicationPassword = publicationPasswordFile
    ? (await readFile(publicationPasswordFile, 'utf8').catch(() => { throw new Error('starter_catalogue_publication_password_missing'); })).trim()
    : undefined;
  const connectionString = runtimeConnectionString(options.databaseUrl);
  const bindings = connectionString
    ? await (await import('./native-composition.ts')).composeNativeBindings(connectionString, originPolicy, config, options.quoteAcceptanceKeyFile
      ? await readQuoteAcceptanceKeyring(options.quoteAcceptanceKeyFile) : undefined, publicationPassword, { readinessJobs: true })
    : pendingBindings();
  const server = createApplication(bindings);
  server.requestTimeout = 25000;
  server.headersTimeout = 10000;
  server.listen(configuredPort, host, () => {
    process.stdout.write(`Neutral store local candidate: http://127.0.0.1:${configuredPort}\n`);
  });
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    server.close(() => { void bindings.close().finally(() => { process.exitCode = 0; }); });
    server.closeIdleConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
