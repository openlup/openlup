// Required installed starter journeys; all private command output stays in memory.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env as processEnvironment } from 'node:process';
import { isDeepStrictEqual, promisify, stripVTControlCharacters } from 'node:util';
import { runPostgresContainer, waitForPostgresTcpReady } from '../tests/helpers/postgresContainer.ts';
import { imageIo, imageReference, pullWithRetry, readCiImage } from './ci-image-pull.mjs';
import { accountCareGroupIndex, catalogueProductsGroupIndex, browserGroupConfigurations, browserGroupNeedsCatalogueTemplate, browserJourneyGroups, remainderGroupIndex, storefrontProofGroupIndex } from '../examples/neutral-store/browser-groups.mjs';
import { isHostedCi, reportFlakyRetries } from './ci-flaky-retry.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const execute = promisify(execFile);
const fixtureRecheck = 'Rerun the starter browser command with --tier fixture.';
export const FIXTURE_PARTS = Object.freeze(['managed', 'owned']);
export const FIXTURE_PART_PHASES = Object.freeze({
  managed: Object.freeze([
    'incomplete_lock',
    'application_client',
    'fixture_proof',
    'fixture_states',
    'owned_exclusive_review',
  ]),
  owned: Object.freeze([
    'scaffold_fixture_proof',
    'owned_fixture_checkout',
  ]),
});

class FixtureDiagnostic extends Error {
  constructor(code, observed, cause, fix) {
    super(`${code}
Observed: ${observed}
Cause: ${cause}
Fix: ${fix}
Recheck: ${fixtureRecheck}`);
    this.code = code;
  }
}

const visibilityCheck = `const fs = require('node:fs');
for (const path of ['/run/secrets/starter_runtime_password', ...process.argv.slice(1)]) {
  try { fs.closeSync(fs.openSync(path, 'r')); } catch (error) {
    if (['ENOENT','EACCES'].includes(error.code)) continue; throw error;
  }
  throw new Error('starter_browser_credential_readable');
}
console.log('Starter browser credential visibility PASS');`;

export const canaryPurchasePattern = 'completes sandbox purchase through the installed engine$';

export function assertCanaryImage(manifest, expected, loaded, daemonManifest) {
  const digest = 'sha256:' + createHash('sha256').update(manifest).digest('hex');
  const config = JSON.parse(manifest).config.digest;
  if (digest !== expected || loaded?.Descriptor?.digest !== expected || ![expected, config].includes(loaded?.Id)
    || JSON.parse(daemonManifest).config.digest !== config) throw new Error('starter_canary_image_identity_mismatch');
  return config;
}

/** The existing purchase spec and installed recovery witness, against the retained image. */
export async function runStarterImageCanary(application, archive, imageDigest, evidence, {
  command = (file, args, input, environment) => execFileSync(file, args, { input, env: environment, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }),
  localImage, pull = pullWithRetry, browserImage = () => resolveBrowserImage(undefined, localImage),
} = {}) {
  const started = performance.now(); let current = 'identity';
  const run = (file, args, input, environment) => {
    try { return command(file, args, input, environment); }
    catch (error) { throw new Error(`starter_canary_${current}_${file}_failed_status_${error.status ?? 'unknown'}`); }
  };
  const phase = async (name, work) => {
    const start = performance.now(); current = name; evidence[name] = { result: 'FAIL' };
    try { await work(); evidence[name].result = 'PASS'; }
    finally { evidence[name].durationMs = Math.round(performance.now() - start); }
  };
  try {
    await withCleanup(async defer => {
      const manifest = run('skopeo', ['inspect', '--raw', `oci-archive:${archive}`]);
      if ('sha256:' + createHash('sha256').update(manifest).digest('hex') !== imageDigest) throw new Error('starter_canary_archive_mismatch');
      run('docker', ['load', '--input', archive]);
      // The containerd store addresses the loaded image by manifest, not configuration.
      const loaded = JSON.parse(run('docker', ['image', 'inspect', imageDigest]))[0];
      const config = assertCanaryImage(manifest, imageDigest, loaded,
        run('skopeo', ['inspect', '--raw', `docker-daemon:${imageDigest}`]));
      evidence.imageDigest = imageDigest; evidence.configDigest = config;
      const postgres = readCiImage('test-postgres'); postgres.sources = postgres.sources.slice(0, 1);
      const reference = await pull(postgres), browser = await browserImage();
      const scratch = await mkdtemp(join(dirname(application), 'canary-'));
      defer(() => rm(scratch, { recursive: true, force: true }));
      const hosts = [], installations = [], sources = [];
      const hardened = (await readFile(join(application, 'compose.yaml'), 'utf8')).includes('OPENLUP_STARTER_PREFLIGHT_HANDOFF');
      const runtime = hardened && await import(pathToFileURL(join(application, 'host/runtime-database.ts')).href);
      await phase('install', async () => {
        for (const id of ['supplements', 'coffee']) {
          const port = await freePort(), baseURL = `http://127.0.0.1:${port}`;
          const project = `canary-${randomBytes(6).toString('hex')}`, override = join(scratch, `${id}.yaml`);
          const handoff = runtime && runtime.prepareRuntimeHandoff(project, [application, scratch]);
          if (handoff) { sources.push(handoff.source); defer(handoff.cleanup); }
          const environment = handoff ? { ...processEnvironment, ...handoff.environment } : processEnvironment;
          const { applicationHealthcheck } = await import(pathToFileURL(join(application, 'host/healthcheck.ts')).href);
          const hostCommand = ['node', '--experimental-strip-types', 'lifecycle.mjs', 'serve-demo', '--configuration', id,
            '--port', String(port), '--listen', '0.0.0.0', '--database-url', 'postgresql://starter_runtime@database:5432/neutral_store',
            '--catalogue-publication-password-file', '/application/.context/catalogue-builds/.publication-password'];
          await writeFile(override, `services:\n  database:\n    image: ${reference}\n    pull_policy: never\n  installation:\n    image: ${imageDigest}\n    pull_policy: never\n  application:\n    image: ${imageDigest}\n    pull_policy: never\n    ports: !override ["127.0.0.1:${port}:${port}"]\n    command: ${JSON.stringify(hostCommand)}\n    healthcheck: ${JSON.stringify(applicationHealthcheck(baseURL, port))}\n`);
          const compose = (args, input) => run('docker', ['compose', '--project-name', project, '--project-directory', application,
            '-f', join(application, 'compose.yaml'), '-f', override, ...args], input, environment);
          defer(() => compose(['down', '--volumes', '--remove-orphans']));
          compose(['up', '--wait', '--no-build', 'database']);
          compose(['run', '--rm', '--no-deps', 'installation', 'node', 'lifecycle.mjs', 'install', '--configuration', id]);
          compose(['up', '--wait', '--no-build', 'application']);
          const state = JSON.parse(run('docker', ['inspect', compose(['ps', '-q', 'application']).trim()]))[0];
          if (state.Image !== loaded.Id) throw new Error('starter_canary_running_image_mismatch');
          hosts.push({ id, baseURL }); installations.push(compose);
        }
      });
      if (runtime && (await readFile(sources[0])).equals(await readFile(sources[1]))) throw new Error('starter_canary_project_credentials_identical');
      if (runtime) evidence.install.projectCredentialIsolation = 'PASS';
      await phase('journey', async () => {
        await writeBrowserFixtures(application, hosts);
        const name = `canary-browser-${randomBytes(6).toString('hex')}`;
        defer(() => { if (run('docker', ['ps', '-aq', '--filter', `name=^${name}$`]).trim()) run('docker', ['rm', '-f', name]); });
        const argv = browserArguments(application, browser, name, localImage), entry = argv.indexOf('node');
        const selection = [...browserJourneyGroups[remainderGroupIndex], 'journey.spec.ts', '--grep', canaryPurchasePattern];
        let output;
        if (runtime) {
          run('docker', [argv[0], '--detach', ...argv.slice(1, entry), 'sleep', '180']);
          const mounts = JSON.parse(run('docker', ['inspect', '--format', '{{json .Mounts}}', name]));
          const roots = mounts.filter(mount => mount.Type === 'bind').map(mount => mount.Source);
          for (const source of sources) runtime.assertRuntimeSourceOutside(source, roots);
          output = run('docker', ['exec', name, 'sh', '-ec', 'timeout 5 node -e "$1" "$2" "$3" && shift 3 && exec "$@"',
            'browser', visibilityCheck, ...sources, ...argv.slice(entry), ...selection]);
        } else output = run('docker', [...argv, ...selection]);
        if (runtime && !output.includes('Starter browser credential visibility PASS')) throw new Error('starter_canary_visibility_missing');
        if (runtime) evidence.journey.credentialVisibility = 'PASS';
        if (!/\b2 passed\b/u.test(output)) throw new Error('starter_canary_purchase_results_missing');
      });
      await phase('recovery', async () => {
        const { PORTABILITY_CONSUMER_PROOF } = await import('./packages/portability-consumer-proof.ts');
        const output = installations[0](['run', '--rm', '--no-deps', '-T', 'installation', 'node', '--input-type=module', '-',
          'postgresql://starter_install@localhost/neutral_store?host=/var/run/postgresql'], PORTABILITY_CONSUMER_PROOF);
        if (!output.includes('Portability installed canonical selected-row recovery PASS')) throw new Error('starter_canary_recovery_missing');
        evidence.recovery.scope = 'Selected-row restore/readback, precision, replay/conflict and guarded-table refusal; not whole-store recovery.';
      });
    });
    evidence.result = 'PASS';
  } finally { evidence.durationMs = Math.round(performance.now() - started); }
}

export function parseArguments(args) {
  const result = {};
  const names = new Map([['--manifest', 'manifest'], ['--expected-commit', 'commit'], ['--local-image', 'localImage'], ['--groups', 'groups'], ['--tier', 'tier'], ['--fixture-part', 'fixturePart']]);
  for (let index = 0; index < args.length; index += 2) {
    const name = names.get(args[index]), value = args[index + 1];
    if (!name || !value || value.startsWith('--') || result[name] !== undefined) throw new Error('starter_browser_arguments_invalid');
    result[name] = value;
  }
  if (!result.manifest || !/^[a-f0-9]{40}$/u.test(result.commit ?? '')) throw new Error('starter_browser_arguments_invalid');
  if (result.tier !== undefined && (result.tier !== 'fixture' || result.groups !== undefined || result.localImage !== undefined))
    throw new Error('starter_browser_arguments_invalid');
  if (result.fixturePart !== undefined) {
    if (result.tier !== 'fixture' || (result.fixturePart !== 'all' && !FIXTURE_PARTS.includes(result.fixturePart)))
      throw new Error('starter_browser_arguments_invalid');
  }
  if (result.tier === 'fixture' && result.fixturePart === undefined) result.fixturePart = 'all';
  if (result.groups !== undefined) {
    if (!/^(?:0|[1-9]\d*)(?:,(?:0|[1-9]\d*))*$/u.test(result.groups)) throw new Error('starter_browser_arguments_invalid');
    result.groups = result.groups.split(',').map(Number);
    if (new Set(result.groups).size !== result.groups.length || result.groups.some(index => index >= browserJourneyGroups.length)) throw new Error('starter_browser_arguments_invalid');
  }
  if (result.localImage && (processEnvironment.CI || result.localImage !== localBrowserReference())) throw new Error('starter_browser_local_image_forbidden');
  return result;
}

function localBrowserReference() {
  return imageReference(readCiImage('starter-browser'), 'mcr.microsoft.com/playwright');
}

export async function resolveBrowserImage(io = imageIo, localImage) {
  if (localImage) {
    if (processEnvironment.CI || localImage !== localBrowserReference()) throw new Error('starter_browser_local_image_forbidden');
    const digests = JSON.parse(await io.exec(['image', 'inspect', localImage, '--format', '{{json .RepoDigests}}']));
    if (!digests.includes(localImage.replace(/:[^/@]+@/u, '@'))) throw new Error('starter_browser_local_image_pin_required');
    return localImage;
  }
  const image = readCiImage('starter-browser');
  if (image.sources.length !== 1 || image.sources[0] !== 'ghcr.io/openlup/playwright') throw new Error('starter_browser_mirror_required');
  return pullWithRetry(image, io);
}

// Reverse acquisition order, attempting every release even after a cleanup error.
// Errors thrown by a withCleanup whose releases did not all succeed, including a work error.
const cleanupFailures = new WeakSet();
export const isCleanupFailure = error => typeof error === 'object' && error !== null && cleanupFailures.has(error);

export async function withCleanup(work) {
  const releases = [];
  let failure;
  let value;
  let releaseFailed = false;
  try { value = await work(release => releases.push(release)); } catch (error) { failure = error; }
  for (const release of releases.reverse()) {
    try { await release(); } catch { releaseFailed = true; failure ??= new Error('starter_browser_cleanup_failed'); }
  }
  if (failure) {
    if (releaseFailed && typeof failure === 'object' && failure !== null) cleanupFailures.add(failure);
    throw failure;
  }
  return value;
}

// An idle node-postgres client or pool emits 'error' when its backend disconnects; without a
// listener Node exits outside withCleanup. Guarded connections record the loss, and the run
// fails after its cleanup, including a loss during cleanup.
export async function withConnectionCleanup(work) {
  const { default: pg } = await import('pg');
  const losses = [];
  const recordLoss = code => { losses.push(code); };
  const lost = () => recordLoss('starter_browser_database_connection_lost');
  // A pool drops its own idle listener from a client it lends out, so guard every client it creates.
  const guard = connection => {
    connection.on('error', lost);
    if (connection instanceof pg.Pool) connection.on('connect', client => client.on('error', lost));
    return connection;
  };
  // Helpers create connections too, so an error that no listener handles is recorded for the
  // whole run instead of ending Node before cleanup.
  process.on('uncaughtException', lost);
  let value;
  try { value = await withCleanup(defer => work(defer, guard, recordLoss)); } finally { process.removeListener('uncaughtException', lost); }
  if (losses.length) throw new Error(losses[0]);
  return value;
}

// A successful browser result cannot erase a host loss, even after its last request.
export function watchStarterHost(child, configuration, defer, recordLoss) {
  let exited = false, stopping = false, finish;
  const stopped = new Promise(done => { finish = done; });
  const lost = () => { if (!stopping) recordLoss(`starter_browser_host_${configuration}_exited`); };
  child.once('exit', () => { exited = true; lost(); finish(); });
  child.on('error', () => {
    lost();
    // A failed spawn emits error/close without exit; other errors can leave a live child.
    if (child.pid === undefined) { exited = true; finish(); }
  });
  defer(async () => {
    if (exited) return;
    stopping = true;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await stopped; } finally { clearTimeout(timer); }
  });
  return () => exited;
}

export function scanPrivateOutput(output, privateValues = []) {
  // SRI uses standard Base64 with algorithm-specific length, padding and pad bits.
  // Only the bare identifier heuristic can mistake these public digests for a token.
  const withoutIntegrity = output.replace(/(?<![A-Za-z0-9+/_=-])(?:sha1-[A-Za-z0-9+/]{26}[AEIMQUYcgkosw048]=|sha256-[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{85}[AQgw]==)(?![A-Za-z0-9+/_=-])/gu, ' ');
  if (privateValues.some(value => value && output.includes(value))
    || /(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|postgres(?:ql)?:\/\/|(?:token|quoteAcceptance|cookie|authorization)["']?\s*[:=]\s*["']?\S{16})/iu.test(output)
    || /(?<![A-Za-z0-9_-])(?:rcv_)?[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/iu.test(withoutIntegrity)) {
    throw new Error('starter_browser_private_output_detected');
  }
}

// Playwright writes its JSON report into the writable fixture mount; only derived fields are printed.
export const browserReportName = 'playwright-report.json';

// The class is built only from matched identifiers, never from message text or values.
// The printed class is always one of these names, never text from a message.
const knownMatchers = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toMatch', 'toMatchObject', 'toContain', 'toContainText', 'toHaveText',
  'toHaveValue', 'toHaveURL', 'toHaveAttribute', 'toHaveCount', 'toHaveLength', 'toBeVisible', 'toBeHidden', 'toBeEnabled', 'toBeDisabled',
  'toBeChecked', 'toBeTruthy', 'toBeFalsy', 'toBeNull', 'toBeDefined', 'toBeUndefined', 'toBeGreaterThan', 'toBeLessThan', 'toThrow']);
const knownReceivers = new Set(['locator', 'page', 'frame', 'request', 'apiRequestContext']);
const knownActions = new Set(['click', 'dblclick', 'fill', 'press', 'type', 'check', 'uncheck', 'selectOption', 'hover', 'focus',
  'setInputFiles', 'goto', 'reload', 'waitFor', 'waitForURL', 'waitForResponse', 'waitForRequest', 'waitForSelector', 'textContent',
  'innerText', 'inputValue', 'evaluate', 'get', 'post', 'fetch']);
const knownErrors = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'AssertionError', 'TimeoutError']);

export function classifyTestFailure(result) {
  if (result?.status === 'timedOut') return 'Test timeout';
  if (result?.status === 'interrupted') return 'Interrupted';
  // Reporter messages carry terminal colour codes inside matcher names.
  const message = String(result?.errors?.[0]?.message ?? result?.error?.message ?? '')
    .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'gu'), '');
  const firstLine = message.split('\n', 1)[0].trim();
  const matcher = /^(?:Error: )?expect(?:\.soft|\.poll)?\((?:locator|page|received|value)?\)(?:\.not)?\.(to[A-Za-z]+)\(/u.exec(firstLine)?.[1];
  if (matcher) return knownMatchers.has(matcher) ? `expect.${matcher}` : 'expect.other';
  const action = /^(?:Error: )?([a-z][A-Za-z]*)\.([a-z][A-Za-z]*): Timeout\b/u.exec(firstLine);
  if (action) return knownReceivers.has(action[1]) && knownActions.has(action[2]) ? `${action[1]}.${action[2]} timeout` : 'action timeout';
  // Only a whole first line that is a code counts; a code-like fragment of a value never does.
  const code = /^(?:(?:Type|Range|Reference|Syntax)?Error: )?((?:starter|acquisition)_[a-z_]+)$/u.exec(firstLine)?.[1];
  if (code) return code;
  const name = /^([A-Z][A-Za-z]*)(?::|$)/u.exec(firstLine)?.[1];
  return name && knownErrors.has(name) ? name : 'unclassified';
}

export function failedTestSummaries(report) {
  const failures = [];
  const visit = (suite, titles) => {
    for (const spec of Array.isArray(suite?.specs) ? suite.specs : []) {
      for (const test of spec.tests ?? []) {
        if (test.status !== 'unexpected' && test.status !== 'flaky') continue;
        const result = test.results?.at(-1);
        failures.push({
          title: [...titles, spec.title].filter(Boolean).join(' › '),
          project: test.projectName ?? '',
          location: `${spec.file ?? suite.file ?? 'unknown'}:${spec.line ?? 0}`,
          durationMs: Math.round(Number(result?.duration ?? 0)),
          errorClass: classifyTestFailure(result),
        });
      }
    }
    // The top-level suite title is the file, which the location already names.
    for (const child of Array.isArray(suite?.suites) ? suite.suites : []) visit(child, [...titles, child.title]);
  };
  for (const suite of Array.isArray(report?.suites) ? report.suites : []) visit(suite, []);
  return failures;
}

export function formatFailedTests(failures, privateValues = []) {
  const lines = failures.map(({ title, project, location, durationMs, errorClass }) =>
    `Starter browser failed test: ${project ? `[${project}] ` : ''}${title} (${location}, ${durationMs} ms): ${errorClass}`);
  try { scanPrivateOutput(lines.join('\n'), privateValues); }
  catch { return [`Starter browser failed tests: ${failures.length}; details withheld because they matched private output`]; }
  return lines.length ? lines : ['Starter browser failed tests: none recorded in the report'];
}

export async function reportFailedTests(reportPath, privateValues = [], log = console.error) {
  let report;
  try { report = JSON.parse(await readFile(reportPath, 'utf8')); }
  catch { log('Starter browser failed tests: report unavailable'); return; }
  let failures;
  try { failures = failedTestSummaries(report); }
  catch { log('Starter browser failed tests: report unreadable'); return; }
  for (const line of formatFailedTests(failures, privateValues)) log(line);
}

export async function reportFixtureProof(output, privateValues, failedReport, log = console.log, commandFailure) {
  // execFile marks a deadline kill with the kill signal and a null exit code.
  const timedOut = commandFailure?.killed && commandFailure.signal === 'SIGTERM' && commandFailure.code === null;
  if (timedOut) log(`Starter fixture proof timed out after ${fixtureProofTimeoutMs} ms`);
  if (failedReport) await reportFailedTests(failedReport, privateValues, log);
  const lines = output.replace(/\x1b\[[0-9;]*m/gu, '').split(/\r?\n/u).filter(line =>
    /^(?:(?:\[WebServer\] )?storefront proof(?: phase |:)|Readiness: fixture_preview;|Sell status: | {2}\S.*(?:UNEXPECTED|observed .* cause .* fix .* recheck ))/u.test(line)
    || (timedOut && /^(?:\[WebServer\] Fixture preview: http:\/\/127\.0\.0\.1:[0-9]+|Running \d+ tests? using \d+ workers?|[·°TF×]+|Error: Timed out waiting \d+ms from config\.webServer\.)$/u.test(line)));
  scanPrivateOutput(lines.join('\n'), privateValues);
  for (const line of timedOut ? lines.slice(-20) : lines) log(line);
}

export const scaffoldBrowserTitles = [
  'scaffold sends a host-valid subscription create after displaying renewal terms',
  'scaffold status reload reads a settled order from the saved reference',
  'scaffold buyer UI serves the copied stylesheet with owned digest and default styling',
  'scaffold buyer UI supports keyboard navigation and focus recovery at 320',
  'scaffold buyer UI supports keyboard navigation and focus recovery at 1280',
  'scaffold buyer UI reflows without horizontal overflow or clipping at 320',
  'scaffold buyer UI displays quote terms and second delivery before consent',
  'scaffold buyer UI displays order totals, card pair and fallback across valid and malformed cases',
  'scaffold buyer UI rejects planted defect: missing_stylesheet',
  'scaffold buyer UI rejects planted defect: suppressed_focus_outline',
  'scaffold buyer UI rejects planted defect: wide_overflow_and_clipping',
  'scaffold buyer UI rejects planted defect: hidden_quote_terms_and_consent',
  'scaffold buyer UI rejects planted defect: hidden_order_total_or_tax',
];

const livePreviewSpec = 'browser/dev-loop.proof.ts';
const livePreviewTitle = 'scaffold preview serves live owned checkout with the fixture label';
// The preview check makes these calls too. The lists above belong to the reports of the other browser checks.
const previewCalls = new Set(['browserType.launch', 'browser.newPage', 'browser.close', 'page.close', 'page.waitForEvent']);
const previewErrors = new Set([...knownErrors, 'EvalError', 'URIError', 'AggregateError']);
const knownBrowserReasons = new Set(['net::ERR_ABORTED', 'net::ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_RESET', 'net::ERR_EMPTY_RESPONSE',
  'net::ERR_FAILED', 'net::ERR_INSUFFICIENT_RESOURCES', 'net::ERR_NETWORK_CHANGED', 'net::ERR_TIMED_OUT',
  'Protocol error (Page.navigate): Not attached to an active page', 'Protocol error (Page.reload): Not attached to an active page',
  'Target page, context or browser has been closed']);

/**
 * The reason of a failed preview test. Only fixed text is printed: a message that the public spec gives to a check,
 * or a name or reason from the lists above. No other part of a message is printed.
 */
function livePreviewReason(firstLine, field, spec) {
  const label = firstLine.replace(/^Timed out: /u, '');
  if (label.includes(' ') && [')', ', 30_000)'].some(end => spec.includes(`, '${label}'${end}`))) return firstLine;
  if (field('failureType') === 'testTimeoutFailure') return 'The test reached its time limit';
  const classification = classifyTestFailure({ error: { message: firstLine } });
  if (classification.startsWith('expect.') && classification !== 'expect.other') return `${classification} failed`;
  const [, receiver, action, rest = ''] = /^([a-z][A-Za-z]*)\.([a-z][A-Za-z]*): (.*)$/u.exec(firstLine) ?? [];
  const call = (knownReceivers.has(receiver) && knownActions.has(action)) || previewCalls.has(`${receiver}.${action}`)
    ? `${receiver}.${action}` : undefined;
  const reason = /^Timeout \d+ms exceeded(?:\.| while waiting |$)/u.test(rest) ? 'Timeout exceeded'
    : [...knownBrowserReasons].find(known => rest === known || [' at ', '; maybe frame was detached?'].some(next => rest.startsWith(known + next)));
  if (call && reason) return `${call}: ${reason}`;
  // TAP leaves the name out when it is only `Error`.
  const name = field('name') ?? 'Error', known = [previewErrors.has(name) ? name : undefined, call].filter(Boolean).join(' in ');
  return `${known ? `${known}. ` : ''}The message is withheld because it can hold private values`;
}

function livePreviewDiagnostic(status, output, spec) {
  // A message can hold a lone carriage return or a Unicode line separator, which a multiline pattern takes for a new line.
  const text = stripVTControlCharacters(output).replace(/\r\n/gu, '\n').replace(/[\r\u2028\u2029]/gu, ' ');
  const failures = text.matchAll(/^not ok \d+ - (.+)\n  ---\n([\s\S]*?)^  \.\.\.$/gmu);
  const checks = Array.from(failures, ([, name, details]) => {
    const field = key => new RegExp(`^  ${key}: (['"\`])(.*)\\1$`, 'mu').exec(details)?.[2];
    const block = key => new RegExp(`^  ${key}: \\|-\\n((?:    .*\\n|\\n)*)`, 'mu').exec(details)?.[1] ?? '';
    // TAP quotes a message of one line and uses a block for a longer one.
    const message = (field('error') ?? block('error')).split('\n').map(line => line.trim().replace(/^at /u, ''));
    const [firstLine] = message;
    // Node copies a message line that looks like a stack frame into the stack, so a line that the message holds is not a
    // frame. Playwright names the file by its path and Node by its URL.
    const [, file, start] = /^(.*browser\/dev-loop\.proof\.ts):(\d+):\d+$/u.exec(field('location') ?? '') ?? [];
    const frames = file ? [...new Set(block('stack').split('\n').map(line => line.trim()).filter(line => !message.includes(line))
      .map(line => /^:(\d+):\d+\)?$/u.exec(line.replace(pathToFileURL(file).href, file).split(file)[1] ?? '')?.[1]).filter(Boolean))] : [];
    const at = frames.length ? `line ${frames.join(', called from line ')}` : start ? `the test at line ${start}` : 'an unknown line';
    const title = name === livePreviewTitle ? livePreviewTitle : livePreviewSpec;
    return `\nFailed test: ${title}\nFailure: ${livePreviewReason(firstLine, field, spec)}\nAt: ${livePreviewSpec}, ${at}`;
  });
  return new FixtureDiagnostic('starter_scaffold_live_preview', `Node test exited with ${status}.${checks.join('')}`,
    'The live preview did not satisfy its browser checks.', `Run ${livePreviewSpec} with OPENLUP_TEST_SCAFFOLD_BROWSER=1 in the scaffolded store.`);
}

/**
 * The scaffold's admitted verdicts are bound to this candidate's run. Each is the one its run manifest names, with the
 * same scenario, width, configuration and fixture tier; it carries the candidate's installed packages and the served
 * build; its clean run creates the order from the owned build; and a read-block control earns no credit: the clean run
 * reaches the blocked state through the authoritative command on that build, and no controlled step observes it.
 * The control a verdict owes comes from the scenario definition and the declared `autoProgress`, never from the
 * verdict's own report of the control it ran.
 */
export function assertScaffoldVerdictBinding({ verdicts, runs, identity, scenarios, autoProgress }) {
  const owned = identity.clients.find(client => client.name === 'owned');
  const ownedBuild = owned && `owned:${owned.digest}`;
  const unbound = (slot, observed) => new FixtureDiagnostic('starter_scaffold_verdict_unbound', `${slot}: ${observed}`,
    'An admitted scaffold verdict is not the evidence of this candidate\'s owned build.',
    'Run the scaffold fixture proof once on the candidate and keep only its verdicts and run manifest.');
  if (!ownedBuild) throw unbound('candidate', 'The candidate build has no owned client.');
  if (runs.length !== verdicts.length) throw unbound('run manifest', `It names ${runs.length} runs for ${verdicts.length} verdicts.`);
  for (const verdict of verdicts) {
    const slot = `${verdict.profile}:${verdict.scenario}:${verdict.width}`;
    const entry = runs.find(item => item.runId === verdict.runId);
    if (!entry || entry.scenario !== verdict.scenario || entry.width !== verdict.width || entry.configuration !== verdict.profile
      || entry.tier !== 'fixture_preview' || verdict.tier !== 'fixture_preview') throw unbound(slot, 'Its run manifest record does not match.');
    if (!isDeepStrictEqual(verdict.build.packages, identity.packages) || !isDeepStrictEqual(verdict.build.clients, identity.clients))
      throw unbound(slot, 'It names other packages or another served build.');
    const scenario = scenarios.find(item => item.id === verdict.scenario);
    if (!scenario) throw unbound(slot, 'Its scenario is not in the installed catalogue.');
    const clean = verdict.steps.filter(step => step.run === 'clean');
    if (scenario.budget.creates > 0) {
      if (!clean.some(step => step.action === 'place_order' && step.clientBuild === ownedBuild
        && step.commands.some(command => command.operation === 'create'))) throw unbound(slot, 'No clean place_order create came from the owned build.');
    } else {
      if (clean.some(step => step.commands.some(command => command.operation === 'create')))
        throw unbound(slot, 'A zero-create scenario issued a create command.');
      if (!clean.some(step => step.clientBuild === ownedBuild))
        throw unbound(slot, 'No clean step ran on the owned build.');
    }
    const required = requiredControl(scenario, autoProgress);
    if (verdict.control?.kind !== required.kind || (required.negates !== undefined && verdict.control.negates !== required.negates))
      throw unbound(slot, `It reports a ${String(verdict.control?.kind)} control where the scenario requires ${required.kind}.`);
    if (required.kind !== 'block_read') continue;
    const blocked = `state:${required.negates}`;
    const at = clean.findIndex(step => step.expectedAnchor === blocked && step.observedAnchors.includes(blocked));
    const authority = at < 0 ? undefined : clean.slice(0, at + 1).reverse().find(step => step.commands.length > 0);
    const operation = required.negates === 'awaiting_payment' ? 'create' : 'read';
    if (verdict.result !== 'passed' || verdict.control.applied !== true || authority?.clientBuild !== ownedBuild
      || !authority.commands.some(command => command.operation === operation))
      throw unbound(slot, `The clean run did not reach ${blocked} through a ${operation} from the owned build under an applied control.`);
    const controlled = verdict.steps.filter(step => step.run === 'control' && step.phase === 'control');
    if (controlled.some(step => step.observedAnchors.includes(blocked) || step.commands.length > 0 && step.clientBuild !== ownedBuild))
      throw unbound(slot, `A controlled step observed ${blocked} or ran on another build.`);
    // The control's own trace: a ${operation} from the owned build under the block, and a step that expected the blocked
    // state and did not observe it. An applied flag alone is no evidence.
    if (!controlled.some(step => step.clientBuild === ownedBuild && step.commands.some(command => command.operation === operation))
      || !controlled.some(step => step.expectedAnchor === blocked && !step.observedAnchors.includes(blocked)))
      throw unbound(slot, `The control run recorded no ${operation} from the owned build under the block that withheld ${blocked}.`);
  }
}

/**
 * The control a scenario's verdict must have run: its own control, except that an `omit_action` of an action the proof
 * declares in `autoProgress` runs as a `block_read`. `negates` is checked where the scenario fixes it.
 */
function requiredControl(scenario, autoProgress) {
  const { kind, negates, action } = scenario.control;
  if (kind === 'block_read' || (kind === 'omit_action' && autoProgress.includes(action))) return { kind: 'block_read', negates };
  return kind === 'omit_action' ? { kind, negates } : { kind };
}

/** Prove the shipped scaffold on an installed, disposable app. */
export async function proveScaffoldFixture(app, run) {
  const declaration = join(app, 'owned/storefront-proof.json');
  const verdictDir = join(app, '.context/storefront-verdicts');
  const requireExit = async (label, file, args, expected, environment) => {
    const { status, output } = await run(file, args, environment);
    if (status !== expected) {
      throw new FixtureDiagnostic(`starter_scaffold_${label}`, `The scaffold step exited with ${status}; expected ${expected}.`,
        'The installed scaffold command did not complete as expected.', 'Check the scaffold step and its installed dependencies.');
    }
    return output;
  };
  const shipped = JSON.parse(await readFile(declaration, 'utf8'));
  const lockPath = join(app, 'package-lock.json');
  const lock = await readFile(lockPath);
  await requireExit('create', process.execPath, ['lifecycle.mjs', 'scaffold', 'client'], 0);
  const { host, ...current } = JSON.parse(await readFile(declaration, 'utf8'));
  assert.deepEqual(current, shipped);
  assert.equal(host.client.dependencyMode, 'application');
  const scaffoldEnvironment = { OPENLUP_TEST_SCAFFOLD_BROWSER: '1' };
  const preview = await run(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=scaffold preview', livePreviewSpec],
    scaffoldEnvironment);
  if (preview.status !== 0) throw livePreviewDiagnostic(preview.status, preview.output, await readFile(join(app, livePreviewSpec), 'utf8').catch(() => ''));
  await rm(verdictDir, { recursive: true, force: true });
  const verdicts = async () => Promise.all((await readdir(verdictDir))
    .filter(name => name.endsWith('.json') && !name.startsWith('run-'))
    .map(async name => JSON.parse(await readFile(join(verdictDir, name), 'utf8'))));
  const report = join(app, '.context', browserReportName);
  await rm(report, { force: true });
  await requireExit('fixture_proof', 'npm', ['run', 'proof:fixture'], 0, { ...scaffoldEnvironment, PLAYWRIGHT_JSON_OUTPUT_FILE: report });
  const tests = testDurationSummaries(JSON.parse(await readFile(report, 'utf8')));
  for (const title of scaffoldBrowserTitles) {
    const matched = tests.filter(test => test.title === title);
    if (matched.length !== shipped.configurations.length || matched.some(test => test.status !== 'passed')) {
      throw new FixtureDiagnostic('starter_scaffold_named_witness_missing', `The browser report lacks a pass for "${title}" in each configuration.`,
        'The scaffold proof did not complete the named checkout or status witness.', 'Run the scaffold fixture proof and check the named browser cases.');
    }
  }
  const clean = await verdicts();
  const kit = await import(pathToFileURL(join(app, 'browser/storefront-proof-kit.ts')).href);
  const matrix = await kit.storefrontProofMatrix(app, 'fixture_preview');
  const manifests = (await readdir(verdictDir)).filter(name => name.startsWith('run-') && name.endsWith('.json'));
  const runs = manifests.length === 1 ? await kit.readStorefrontRunManifest(app, manifests[0].slice(4, -5), 'fixture_preview') : [];
  const { build: identity } = await kit.storefrontBuildIdentity(app, await kit.readStorefrontProof(app, 'fixture_preview'), undefined, 'fixture_preview');
  // The scenario definitions come from the installed candidate package, as the runner that wrote the verdicts read them.
  const testing = await import(installedPlatformEntry(app, 'storefront/testing').href);
  assertScaffoldVerdictBinding({ verdicts: clean, runs, identity, scenarios: testing.storefrontScenarios, autoProgress: shipped.autoProgress ?? [] });
  const slot = ({ profile, scenario, width }) => `${profile}:${scenario}:${width}`;
  assert.deepEqual(clean.map(slot).sort(), matrix.map(slot).sort());
  assert(clean.every(verdict => verdict.harness.adapter.kind === 'default'));
  for (const [scenario, result] of [
    ['client_action_pending_reload_return', 'passed'], ['paid_pending_activation', 'passed'], ['duplicate_submit', 'safety_only'],
  ]) {
    for (const expected of matrix.filter(slot => slot.scenario === scenario)) {
      const verdict = clean.find(item => slot(item) === slot(expected) && item.result === result);
      const owned = verdict?.build.clients.find(client => client.name === 'owned');
      const submit = verdict?.steps.find(step => step.run === 'clean' && step.action === 'place_order'
        && step.commands.some(command => command.operation === 'create'));
      if (!owned || submit?.clientBuild !== `owned:${owned.digest}`) {
        throw new FixtureDiagnostic('starter_scaffold_owned_submit_missing', `No scaffold-owned checkout submit was proved for ${slot(expected)}.`,
          'The fixture verdict lacks a create command attributed to the scaffold build.',
          'Check the checkout submit handler and the serving build recorded in the fixture verdict.');
      }
    }
  }
  assert.deepEqual(await readFile(lockPath), lock);
  const unitEntries = await readdir(join(app, 'owned/client'), { recursive: true, withFileTypes: true });
  assert(!unitEntries.some(file => ['package.json', 'package-lock.json', 'node_modules'].includes(file.name)));
  const builds = [...new Set(clean.map(verdict => JSON.stringify(verdict.build.clients)))].map(serialized => JSON.parse(serialized));
  const view = join(app, 'owned/client/src/checkout.tsx');
  const source = await readFile(view, 'utf8');
  const removed = source.replace('data-openlup-action={action.place_order}', '');
  if (removed === source) throw new Error('starter_scaffold_anchor_control_unchanged');
  await writeFile(view, removed);
  try {
    await rm(verdictDir, { recursive: true, force: true });
    const output = await requireExit('anchor_control', 'npm', ['run', 'proof:fixture', '--', '--scenario', 'duplicate_submit', '--width', '320'], 1);
    const [verdict] = await verdicts();
    const anchor = verdict?.findings[0];
    if (verdict?.scenario !== 'duplicate_submit' || verdict.width !== 320 || verdict.result !== 'failed'
        || verdict.harness.adapter.kind !== 'default' || anchor?.code !== 'adapter_anchor_missing'
        || anchor.run !== 'clean' || !anchor.observed.includes('action:place_order did not resolve')
        || !verdict.findings.some(finding => finding.code === 'checkout_create_missing'))
      throw new Error('starter_scaffold_anchor_control_verdict');
    if (!/0 passed, 0 safety_only, 0 not_run \(declared\), 1 other/u.test(output))
      throw new Error('starter_scaffold_anchor_control_proof_credit');
    const verification = JSON.parse(await requireExit('anchor_control_verify', process.execPath, ['lifecycle.mjs', 'verify', '--json'], 1));
    const proven = verification.storefront.flows.find(flow => flow.id === 'purchase_continuation')?.proven;
    const fixture = proven?.tiers.find(tier => tier.id === 'fixture_preview');
    const rejected = fixture?.present.find(row => row.scenario === 'duplicate_submit' && row.width === 320
      && row.result === 'failed' && row.freshness === 'current');
    const refusal = rejected?.refusal;
    if (fixture?.state !== 'unmet' || !refusal?.cause.includes('(checkout_create_missing)') ||
      !refusal.recheck.includes('--scenario duplicate_submit --width 320') ||
      !proven.findings.some(finding => finding.observed === refusal.observed && finding.cause === refusal.cause))
      throw new Error('starter_scaffold_anchor_control_readiness_credit');
  } finally { await writeFile(view, source); }
  return { slots: clean.length, builds };
}

/** Every test in the report with its final attempt's duration and status; the dot reporter prints no durations. */
export function testDurationSummaries(report) {
  const tests = [];
  const visit = (suite, titles) => {
    for (const spec of Array.isArray(suite?.specs) ? suite.specs : []) {
      for (const test of spec.tests ?? []) {
        const results = Array.isArray(test.results) ? test.results : [];
        const result = results.at(-1);
        tests.push({
          title: [...titles, spec.title].filter(Boolean).join(' › '),
          project: test.projectName ?? '',
          durationMs: Math.round(Number(result?.duration ?? 0)) || 0,
          evidence: (result?.annotations ?? []).filter(annotation => annotation.type === 'commerce-expectation')
            .map(annotation => annotation.description),
          status: String(result?.status ?? test.status ?? 'unknown'),
          retries: Math.max(results.length - 1, 0),
        });
      }
    }
    for (const child of Array.isArray(suite?.suites) ? suite.suites : []) visit(child, [...titles, child.title]);
  };
  for (const suite of Array.isArray(report?.suites) ? report.suites : []) visit(suite, []);
  return tests;
}

// Check the selected projects, even if a different project passed a test with the same title.
export function assertDatabaseQuoteParity(tests, projects, witness = 'storefront proof price parity') {
  if (!projects.length) throw new Error('starter_browser_price_projects_missing');
  for (const project of projects) {
    for (const mode of ['one_time', 'subscription']) {
      const title = witness + ' ' + mode;
      const matches = tests.filter(test => test.project === project && test.title === title);
      if (matches.length !== 1 || matches[0].status !== 'passed') {
        throw new Error(`starter_browser_witness_results_missing: ${title} (${project})`);
      }
    }
  }
}

// A passing test title cannot stand in for the expected cases in its final attempt.
export function assertCommerceExpectations(tests, projects, source) {
  assertDatabaseQuoteParity(tests, projects, 'commerce expectations');
  const digest = createHash('sha256').update(source).digest('hex');
  const { profiles } = JSON.parse(source);
  for (const project of projects) {
    const profile = profiles[project];
    for (const mode of ['one_time', 'subscription']) {
      const expected = profile?.cases.filter(row => row.mode === mode);
      const test = tests.find(row => row.project === project && row.title === 'commerce expectations ' + mode);
      const actual = (test.evidence ?? []).map(value => JSON.parse(value));
      const matches = row => actual.filter(item => item.configuration === project && item.mode === mode &&
        item.digest === digest && item.offerRevision === profile.offerRevision && item.currency === profile.currency &&
        /^[a-f0-9]{64}$/u.test(item.priceDigest) && ['id', 'sku', 'quantity', 'unitMinor', 'shippingMinor',
          'discountMinor', 'taxMinor', 'totalMinor'].every(key => item[key] === row[key])).length === 1;
      if (!expected?.length || expected.length !== actual.length || !expected.every(matches)) {
        throw new Error(`starter_browser_commerce_evidence_missing: ${project} ${mode}`);
      }
    }
  }
}

const subscriptionReview = 'subscription review keeps the second and regular charges through settlement';
const publishedPurchase = 'published one_time purchase, admin reprice with buyer reconfirmation, and immutable historical order totals';

const publishedCatalogue = [publishedPurchase, ...[320, 1280].map(width => `lists and quotes the exact published SKU at ${width}px`)];
const addressTax = 'US tax-exclusive M2-A1 journey: pricing V2, destination_v2, Quote V2 dynamic NY/CA tax, Prop 65 (PDP/checkout/paid-mail), and sales tax draft line';
const requiredDatabaseTests = new Map([
  [accountCareGroupIndex, ['database subscription care › account contracts preserve the signed-in projection']],
  [catalogueProductsGroupIndex, publishedCatalogue],
  [storefrontProofGroupIndex, ['storefront proof preserves native intake and operator authority', subscriptionReview]],
  [remainderGroupIndex, [addressTax]],
]);

export function assertDatabaseAccountCatalogueContracts(tests, group) {
  const required = requiredDatabaseTests.get(group) ?? [];
  const passed = new Set(tests.filter(test => test.status === 'passed').map(test => test.title));
  for (const title of required) {
    if (!passed.has(title)) throw new Error(`starter_browser_witness_results_missing: ${title}`);
  }
}

export const testDurationLineLimit = 60;

export function formatTestDurations(tests, { group, privateValues = [], limit = testDurationLineLimit } = {}) {
  const sorted = [...tests].sort((left, right) => right.durationMs - left.durationMs
    || left.project.localeCompare(right.project) || left.title.localeCompare(right.title));
  const totalMs = sorted.reduce((sum, { durationMs }) => sum + durationMs, 0);
  const total = `Starter browser test durations: ${group === undefined ? '' : `group ${group}, `}${sorted.length} tests, total ${totalMs} ms`;
  if (!sorted.length) return [`${total}; none recorded in the report`];
  const lines = sorted.slice(0, limit).map(({ title, project, durationMs, status, retries }) =>
    `Starter browser test duration: ${project ? `[${project}] ` : ''}${title}: ${durationMs} ms, ${status}${retries ? `, retries ${retries}` : ''}`);
  const rest = sorted.slice(limit);
  if (rest.length) lines.push(`Starter browser test durations: ${rest.length} more tests, ${rest.reduce((sum, { durationMs }) => sum + durationMs, 0)} ms`);
  try { scanPrivateOutput(lines.join('\n'), privateValues); }
  catch { return [`${total}; details withheld because they matched private output`]; }
  return [...lines, total];
}

/** Prints the group's per-test durations; a missing or unreadable report prints one warning and never fails the group. */
export async function reportTestDurations(reportPath, options = {}, log = console.log) {
  let lines;
  try { lines = formatTestDurations(testDurationSummaries(JSON.parse(await readFile(reportPath, 'utf8'))), options); }
  catch { lines = ['Starter browser test durations: report unavailable']; }
  for (const line of lines) log(line);
}

export function capturePrivateValues(message) {
  const record = message.record ?? message;
  const values = ['token', 'rawToken', 'email', 'recipient', 'recoveryUrl', 'completionUrl', 'orderRef']
    .map(key => record[key]).filter(value => typeof value === 'string' && value.length > 0);
  for (const value of [...values]) {
    try {
      const token = new URL(value, 'http://127.0.0.1').searchParams.get('token');
      if (token) values.push(token);
    } catch { /* A contact value is not a URL. */ }
  }
  return values;
}

export async function writeBrowserFixtures(app, entries) {
  const directory = join(app, '.context/care-browser');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(join(app, '.context/catalogue-builds'), { recursive: true, mode: 0o700 });
  await mkdir(join(app, storefrontVerdictDirectory), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'fixtures.json'), JSON.stringify(entries), { mode: 0o600 });
  await writeFile(join(app, '.context/database-ui-hosts.json'),
    JSON.stringify(entries.map(({ id, baseURL }) => ({ id, baseURL }))), { mode: 0o600 });
}

export function browserContainerArguments(app, reference, name, localImage, mounts = []) {
  if (reference !== imageReference(readCiImage('starter-browser')) && (processEnvironment.CI || !localImage || reference !== localBrowserReference())) throw new Error('starter_browser_mirror_required');
  return ['run', '--rm', '--pull=never', '--name', name, '--network=host', '--read-only',
    '--user', `${process.getuid()}:${process.getgid()}`,
    '--tmpfs', '/tmp:rw,nosuid,nodev', '--ipc=host', '-e', 'CI=true', '-e', 'HOME=/tmp',
    '--mount', `type=bind,src=${app},dst=/app,readonly`, ...mounts,
    '--workdir', '/app', reference];
}

/** Where the storefront proof writes its verdicts and run manifest, relative to the application root. */
export const storefrontVerdictDirectory = '.context/storefront-verdicts';

const continuationId = 'purchase_continuation';
const activationGap = 'The starter PostgreSQL driver does not produce activation_pending.';

async function purchaseReadiness(app, command, env, json = true) {
  const output = await command(process.execPath, ['lifecycle.mjs', 'verify', ...(json ? ['--json'] : [])],
    app, env, browserCommandTimeoutMs, 1);
  if (!json) return output;
  const { flows, sellStatus } = JSON.parse(output).storefront;
  return {
    proven: flows.find(flow => flow.id === continuationId).proven,
    proof: sellStatus.capabilities.find(row => row.id === continuationId)?.proof,
    summary: sellStatus.summary,
  };
}

function assertFixtureReadiness(proven) {
  const fixture = proven.tiers.find(tier => tier.id === 'fixture_preview');
  if (fixture?.state !== 'met'
    || !proven.configurations.every(profile => [320, 1280].every(width => fixture.present.some(row =>
      row.profile === profile && row.width === width && row.scenario === 'paid_pending_activation'
      && row.result === 'passed' && row.freshness === 'current' && row.control.applied && !row.refusal)))
    || !proven.gaps?.some(finding => finding.observed.includes('paid_pending_activation') && finding.cause === activationGap))
    throw new Error('starter_browser_fixture_readiness_missing');
}

async function assertOrdinaryFixtureReadiness(app, command, env) {
  const directory = join(app, storefrontVerdictDirectory);
  const bytes = async () => {
    const names = (await readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => entry.name).sort();
    return Promise.all(names.map(async name => [name, await readFile(join(directory, name))]));
  };
  const before = await bytes();
  const { proven, proof, summary } = await purchaseReadiness(app, command, env);
  assertFixtureReadiness(proven);
  const rendered = await purchaseReadiness(app, command, env, false);
  if (proof !== 'unmet' || proven.state !== 'unmet' ||
    proven.tiers.find(tier => tier.id === 'postgres_sandbox')?.state !== 'not_run' ||
    !rendered.includes(summary) || !rendered.includes(activationGap))
    throw new Error('starter_browser_fixture_sell_status');
  if (!isDeepStrictEqual(await bytes(), before)) throw new Error('starter_browser_verify_changed_evidence');

  const index = join(app, 'dist/index.html');
  const served = await readFile(index);
  await writeFile(index, Buffer.concat([served, Buffer.from('\n<!-- changed served build -->\n')]));
  try {
    const changed = await purchaseReadiness(app, command, env);
    if (changed.proof !== 'unmet' || changed.proven.tiers.find(tier => tier.id === 'fixture_preview')?.state !== 'unmet' ||
      !changed.proven.findings.some(finding => finding.observed.includes('stale verdict')))
      throw new Error('starter_browser_fixture_served_build_still_credited');
  } finally { await writeFile(index, served); }
}

export function browserArguments(app, reference, name, localImage, proofRun, { scaffold = false, checkout = false, verdictRoot = join(app, storefrontVerdictDirectory) } = {}) {
  const fixtures = `type=bind,src=${join(app, '.context/care-browser')},dst=/app/.context/care-browser`;
  // The catalogue proof stages the installed receipt for the host to verify.
  const builds = `type=bind,src=${join(app, '.context/catalogue-builds')},dst=/app/.context/catalogue-builds`;
  // The application mount is read-only; the storefront proof writes its verdicts through this one.
  const verdicts = `type=bind,src=${verdictRoot},dst=/app/${storefrontVerdictDirectory}`;
  // The JSON report lands in the writable fixture mount so a failed group can name its failed tests.
  const report = ['-e', `PLAYWRIGHT_JSON_OUTPUT_FILE=/app/.context/care-browser/${browserReportName}`,
    ...(proofRun ? ['-e', `OPENLUP_STOREFRONT_PROOF_RUN=${proofRun}`] : []),
    ...(checkout ? ['-e', 'OPENLUP_STOREFRONT_PURCHASE_EVIDENCE=1'] : []),
    ...(scaffold ? ['-e', 'OPENLUP_TEST_SCAFFOLD_BROWSER=1'] : [])];
  // The opt-in journey shares local receipts with the worker and writes screenshots in its own disposable .context.
  const mounts = checkout ? ['--mount', `type=bind,src=${join(app, '.context')},dst=/app/.context`]
    : ['--mount', fixtures, '--mount', builds, '--mount', verdicts];
  return [...browserContainerArguments(app, reference, name, localImage, [...mounts, ...report]),
    'node', 'node_modules/@playwright/test/cli.js', 'test', '--config', 'playwright.database.config.ts',
    '--workers=1', '--retries=0', '--reporter=dot,json', '--output=/tmp/test-results'];
}

const fixtureStatesSpec = 'browser/fixture-mode.spec.ts';
const fixtureBehaviorTests = [
  'exclusive fixture quotes render tax and payable',
  'exclusive one-time review clears assent when tax changes at the same payable',
  ...[320, 1280].map(width => `exclusive subscription merchandise-only revalidation clears assent at ${width} pixels`),
  'exclusive tax-added state sheet captures both widths',
  'exclusive embedded orders retain frozen tax and payable',
  'owned client uses shared transport on a supplied build',
  'fixture HTTP account and catalogue contracts preserve session and binding reach',
  'fixture HTTP intake retains unavailable bindings and operator admission',
  'fixture HTTP quote contract one_time',
  'fixture HTTP quote contract subscription',
  'fixture checkout checks fresh totals and preserves refuse_changed replay',
  'fixture checkout checks fresh totals and preserves update_in_place replay',
  'the state sheet captures staged card retry and resumed handoff',
  'fixture price change requires a second review before creating an order',
  'a failed element load remounts without sending a payment command',
  'a declined card retry returns an element for the same attempt',
  'the card binding retains card-only options and waits for authority',
  'the fixture element reload and return scenario passes at 320 pixels',
];
export const ownedExclusiveReviewTests = [320, 1280].map(width =>
  `exclusive review displays supplied tax and revalidates assent at ${width} pixels`);
const restartSpec = 'owned/browser/configurator.spec.ts';
const restartTests = [
  'a lost checkout response survives restarting the host with an owned checkout build',
  'a different browser storage name creates a second payable order',
];

const nativeScaffoldTests = [
  'releases, prices and activates a saved SKU from the operator panel',
  'scaffold sends the current acquisition quote token to native checkout',
  'scaffold refuses native checkout after sign-in changes the buyer scope',
  'scaffold opens the account-selected native order after a recovery link',
  'en: returns portal starts from a paid position and restores its receipt in a new session',
  'en: recovery extension one_time expired-policy Pay creates one replacement and one attempt, then pays it',
  'scaffold account handoff reaches completion with the just-issued credential while tab storage throws',
];
/** The reviewed-total money witnesses through the owned checkout, in both purchase modes. */
const ownedMoneyTests = [
  `owned client: ${subscriptionReview}`,
  'owned client: one-time checkout reconfirms after changed total',
  'owned client: subscription checkout refuses a total that moved after review and needs fresh assent before one order',
];

const ownedCatalogueTests = [...publishedCatalogue, addressTax].map(title => `owned client: ${title}`);

async function withNativeScaffold(app, scratch, command, env, run) {
  const declaration = join(app, 'owned/storefront-proof.json');
  const unit = join(app, 'owned/client');
  const saved = await mkdtemp(join(scratch, 'native-scaffold-'));
  const original = join(saved, 'storefront-proof.json');
  // The database matrix has already adjusted the proof widths. Keep that
  // declaration while the native scaffold witness uses the shipped defaults.
  await rename(declaration, original);
  try {
    await command(process.execPath, ['lifecycle.mjs', 'scaffold', 'client'], app, env);
    await command('npm', ['run', 'build'], app, env);
    await run();
  } finally {
    await rename(unit, join(saved, 'client')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rename(declaration, join(saved, 'scaffold-proof.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rename(original, declaration);
  }
}

export async function runRequiredBrowserWitness({ label, report, run, recheck, privateValues, requiredTitles, count }) {
  const started = performance.now();
  // Invalidate any earlier result without unlinking a file shared through a Docker bind mount.
  await writeFile(report, '', { mode: 0o600 });
  try {
    await run();
    const tests = testDurationSummaries(JSON.parse(await readFile(report, 'utf8')));
    const passedTitles = new Set(tests.filter(test => test.status === 'passed').map(test => test.title));
    const missingTitles = requiredTitles.filter(title => !passedTitles.has(title));
    if (missingTitles.length) console.error(`Starter ${label} missing passes: ${missingTitles.join(', ')}`);
    if (missingTitles.length || (count !== undefined && tests.length !== count) || tests.some(test => test.status !== 'passed')) {
      throw new Error('starter_browser_witness_results_missing');
    }
    console.log(`Starter ${label}: ${tests.length} passed in ${Math.round(performance.now() - started)} ms`);
  } catch (error) {
    await reportFailedTests(report, privateValues);
    console.error(`Observed: ${label} did not report all required passes.
Cause: test selection, host startup, or browser execution failed.
Fix: check the selected specs, host inputs and pinned Chromium shell.
Recheck: ${recheck}`);
    throw error;
  }
}

function installedPlatformEntry(app, entry) {
  const installed = createRequire(join(app, 'package.json'));
  return pathToFileURL(installed.resolve(`@openlup/platform/${entry}`));
}

export async function readInstalledFixtureCatalogue(app) {
  const { storefrontFixtureStates } = await import(installedPlatformEntry(app, 'storefront/testing').href);
  if (!Array.isArray(storefrontFixtureStates)) {
    throw new FixtureDiagnostic('starter_browser_fixture_catalogue_missing',
      '@openlup/platform/storefront/testing does not export a storefrontFixtureStates array.',
      'The installed @openlup/platform package is missing the fixture state catalogue.',
      'Use a candidate package that exports storefrontFixtureStates from @openlup/platform/storefront/testing.');
  }
  return storefrontFixtureStates;
}

export async function runFixtureStateWitness(storefrontFixtureStates, { report, run, privateValues }) {
  await runRequiredBrowserWitness({
    label: 'named fixture states', report, privateValues,
    requiredTitles: [...storefrontFixtureStates.map(({ id }) => `fixture address opens ${id}`), ...fixtureBehaviorTests],
    recheck: fixtureRecheck,
    run: async () => {
      try { await run(); }
      catch (error) { throw new Error('starter_browser_fixture_states_failed', { cause: error }); }
    },
  });
}

async function stageOwnedRestart(app, defer, command, env) {
  const source = join(root, 'examples/neutral-store/test/fixtures/client-unit');
  const owned = join(app, 'owned');
  const client = join(owned, 'client');
  const spec = join(app, restartSpec);
  const proofFile = join(owned, 'storefront-proof.json');
  const pristine = await readFile(proofFile);
  defer(async () => { await writeFile(proofFile, pristine); });
  await mkdir(client);
  defer(() => rm(client, { recursive: true, force: true }));
  for (const file of ['package.json', 'package-lock.json', 'index.html', 'tsconfig.json']) {
    await copyFile(join(source, file), join(client, file));
  }
  await mkdir(join(client, 'src'));
  await copyFile(join(source, 'vite.config.mjs.txt'), join(client, 'vite.config.mjs'));
  for (const file of await readdir(join(source, 'src'))) {
    await copyFile(join(source, 'src', file), join(client, 'src', file.replace(/\.txt$/u, '')));
  }
  await mkdir(dirname(spec));
  defer(() => rm(dirname(spec), { recursive: true, force: true }));
  await copyFile(join(source, 'configurator.spec.ts.txt'), spec);
  const proof = JSON.parse(pristine);
  await writeFile(proofFile, JSON.stringify({ ...proof, host: { client: {
    directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'],
  } } }));
  await command('npm', ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--fund=false'], client, env);
  await command('npm', ['run', 'build'], client, env);
}

export async function acquireStarterPostgres(defer, io = { start: runPostgresContainer, ready: waitForPostgresTcpReady }) {
  const password = randomBytes(32).toString('hex');
  // The helper resolves its default test-postgres inventory pin through the shared pull loop.
  const container = await io.start({ name: `starter-browser-postgres-${randomBytes(6).toString('hex')}`, password });
  defer(() => container.remove());
  if (!await io.ready(container.connectionString)) throw new Error('starter_browser_postgres_not_ready');
  return { ...container, password };
}

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((done, reject) => probe.close(error => error ? reject(error) : done()));
  return port;
}

export const defaultRetryBudgetMs = 300_000;
/** Every command's time limit, and the Playwright command of each group except the storefront proof. */
export const browserCommandTimeoutMs = 300_000;
/**
 * The storefront proof group runs the PostgreSQL scenarios at two widths with one worker. Give it twice the
 * single-width command budget and leave time in the job for fixture proof, installation and cleanup.
 */
export const storefrontProofCommandTimeoutMs = 1_080_000;
// The shorter fixture quiet window targets a browser phase of roughly two minutes on four workers.
// Allow 15 minutes for the full command within the 20-minute job limit.
const fixtureProofTimeoutMs = 900_000;

/** The Playwright command's time limit for one browser group. */
export function groupCommandTimeoutMs(groupIndex) {
  return groupIndex === storefrontProofGroupIndex ? storefrontProofCommandTimeoutMs : browserCommandTimeoutMs;
}

/**
 * The storefront proof of the extracted application, read only when the selected groups include the proof group,
 * after the install and build and before any database starts. A refusal prints its four parts and fails the shard.
 */
export async function readSelectedStorefrontProof(app, groups, read, log = console.error) {
  if (groups && !groups.includes(storefrontProofGroupIndex)) return null;
  try { return await read(app); } catch (error) {
    if (typeof error?.observed === 'string') log(`${error.code}: observed ${error.observed} cause ${error.causeText} fix ${error.fix} recheck ${error.recheck}`);
    throw new Error('starter_browser_storefront_proof_refused');
  }
}
// The catalogue upgrade runs after the groups (about 143 s hosted); cleanup alone needs far less.
export const catalogueUpgradeReserveMs = 210_000;
export const groupCleanupReserveMs = 30_000;

/** Time left for the groups and their tail when the groups start. */
export function starterBrowserRetryBudgetMs(env = processEnvironment, now = Date.now()) {
  const value = Number(env.OPENLUP_STARTER_BROWSER_RETRY_BUDGET_MS);
  const budgetMs = Number.isSafeInteger(value) && value > 0 ? value : defaultRetryBudgetMs;
  const jobStarted = Number(env.OPENLUP_STARTER_BROWSER_JOB_STARTED_MS);
  const elapsedMs = Number.isSafeInteger(jobStarted) && jobStarted > 0 ? Math.max(0, now - jobStarted) : 0;
  return Math.max(0, budgetMs - elapsedMs);
}

/**
 * Only a journeys failure on the first attempt, with hosted-CI retry enabled and a
 * completed cleanup, reruns the group, and only when the rerun still fits: the time
 * this run has used, one more attempt as long as the failed one, an equal estimate
 * for every later group and the reserved tail must all fit inside the budget.
 */
export function decideBrowserGroupRetry(phase, attempt, retryEnabled,
  { cleanupFailed = false, usedMs = 0, attemptMs = 0, laterGroups = 0, reserveMs = 0, budgetMs = defaultRetryBudgetMs } = {}) {
  if (phase !== 'journeys') return 'abort';
  if (!retryEnabled || attempt !== 1 || cleanupFailed) return 'fail';
  return usedMs + attemptMs * (1 + laterGroups) + reserveMs > budgetMs ? 'budget' : 'retry';
}

// Preserve later test diagnostics, but do not repeat a failed infrastructure setup.
// A journeys failure in hosted CI reruns the whole group once on fresh disposable state.
export async function runBrowserGroups(runGroup, currentPhase, groups = browserJourneyGroups.map((_, index) => index),
  { retryJourneys = false, reportFlaky = reportFlakyRetries, budgetMs = defaultRetryBudgetMs, reserveMs = 0, now = () => performance.now() } = {}) {
  let failure;
  const runStarted = now();
  for (const [position, index] of groups.entries()) {
    const selection = browserJourneyGroups[index];
    for (let attempt = 1; ; attempt += 1) {
      const started = now();
      try {
        await runGroup(index, selection, attempt);
        if (attempt > 1) reportFlaky([`starter browser group ${index + 1}`]);
        break;
      } catch (error) {
        const phase = currentPhase();
        console.error(`Starter browser group ${index + 1} failed during ${phase}${attempt > 1 ? ' on retry' : ''}`);
        const decision = decideBrowserGroupRetry(phase, attempt, retryJourneys,
          { cleanupFailed: isCleanupFailure(error), usedMs: now() - runStarted, attemptMs: now() - started,
            laterGroups: groups.length - position - 1, reserveMs, budgetMs });
        if (decision === 'abort') throw error;
        if (decision === 'budget') console.error(`Starter browser group ${index + 1} retry skipped: budget`);
        if (decision === 'retry') { console.error(`Retrying starter browser group ${index + 1} once`); continue; }
        failure ??= error;
        break;
      }
    }
  }
  if (failure) throw failure;
}

export const catalogueUpgradeGroupIndex = 1;

export async function runCatalogueUpgrade({ tier, groups, manifest, commit, localImage }, reference, prove) {
  if (tier === 'fixture' || (groups && !groups.includes(catalogueUpgradeGroupIndex))) return;
  await prove(manifest, commit, { reference, localImage, containerArguments: browserContainerArguments });
}

export function starterBrowserFailure(error, phase, privateValues = []) {
  // Never publish raw assertion bodies, SQL details, connection strings or child errors.
  if (error instanceof FixtureDiagnostic) {
    try { scanPrivateOutput(error.message, privateValues); }
    catch { return new Error(error.code); }
    return error;
  }
  if (phase === 'catalogue_upgrade') {
    const code = error?.code;
    if (code === 'starter_catalogue_browser_server_not_ready') return new Error(code);
    if (code === 'starter_catalogue_browser_startup_failed') {
      const fix = "Check that the pinned browser image is present or pullable as configured, that its Playwright and browser versions match the app's installed Playwright, and that the Playwright module loads and the browser launches inside the container.";
      return new Error(`${code}\nFix: ${fix}`, { cause: error.cause });
    }
    return new Error('starter_browser_catalogue_upgrade_failed');
  }
  // A Node system error code (ENOENT, EPERM...) is checked first: no SQLSTATE class starts with E.
  const code = typeof error?.code === 'string' ? error.code : '';
  const refusal = /qualified PostgreSQL installation refused: ([a-z0-9_]+)/u.exec(error.message)?.[1]
    ?? (/^E[A-Z]+$/u.test(code) ? `node_${code}` : /^[A-Z0-9]{5}$/u.test(code) ? `sqlstate_${code}` : undefined);
  return new Error(/^starter_[A-Za-z_]+$/u.test(error.message) ? error.message : `starter_browser_${phase}_failed${refusal ? `_${refusal}` : ''}`);
}

function fixtureSlotKey({ scenario, tier, profile, channel, width }) {
  return JSON.stringify([scenario, tier, profile, channel, width ?? null]);
}

/** Exercise ordinary installed verification with older positives and a real newer rejection. */
export async function proveRetainedFixtureHistory(app, rejected, verify) {
  const testing = installedPlatformEntry(app, 'storefront/testing');
  const { storefrontScenarios } = await import(testing.href);
  const { purchaseContinuationFlow } = await import(installedPlatformEntry(app, 'lifecycle').href);
  // This CI witness sits outside the public package API. Use the runner's installed control calculation.
  const { controlIdentity, effectiveControl, POLICIES } = await import(new URL('../registry/scenarioControl.js', testing).href);
  const {
    expectedStorefrontResult, fixtureOutcomes, judgeStorefrontVerdict, proofOwnsCheckout, readStorefrontProof,
    recordStorefrontRun, storefrontBuildIdentity, storefrontVerdictBasename, writeStorefrontVerdict,
  } = await import(pathToFileURL(join(app, 'browser/storefront-proof-kit.ts')).href);
  const tier = 'fixture_preview';
  const proof = await readStorefrontProof(app, tier);
  const identity = await storefrontBuildIdentity(app, proof, undefined, tier);
  const clientBuild = 'owned:' + identity.build.clients.find(item => item.name === 'owned').digest;
  const { surfaces } = proof.proofFile.routes;
  const checkoutPath = proofOwnsCheckout(proof) ? surfaces.checkout : surfaces.cart;
  const { configurations, changedPayloadPolicy = POLICIES[0], autoProgress = [] } = proof.proofFile;
  const tierSpec = purchaseContinuationFlow.tiers.find(item => item.id === tier);
  const requirements = tierSpec.scenarios;
  const slots = new Map();
  for (const { id: scenario, result } of requirements) {
    for (const profile of configurations) {
      for (const channelSpec of purchaseContinuationFlow.channels) {
        const channel = channelSpec.id;
        for (const width of tierSpec.widths ?? channelSpec.widths ?? [undefined]) {
          const slot = { scenario, tier, profile, channel, width };
          slots.set(fixtureSlotKey(slot), { slot, result });
        }
      }
    }
  }
  const plantedKey = fixtureSlotKey({ scenario: 'duplicate_submit', tier, profile: proof.configuration, channel: 'browser_ui', width: 1280 });
  if (fixtureSlotKey(rejected) !== plantedKey || !slots.has(plantedKey))
    throw new Error('starter_owned_fixture_rejected_slot_missing');

  // Retained support records isolate admission and precedence. The browser runs supply the checkout evidence.
  const supportTag = `support-${randomBytes(12).toString('hex')}`;
  for (const [index, { slot, result }] of [...slots.values()].entries()) {
    const { scenario, width, profile } = slot;
    const target = storefrontScenarios.find(item => item.id === scenario);
    const expected = expectedStorefrontResult(target, fixtureOutcomes);
    const control = controlIdentity(effectiveControl(target, changedPayloadPolicy, autoProgress));
    const runId = `${supportTag}-${index}`;
    const row = {
      ...slot, formatVersion: 1, runId,
      completedAt: '2000-01-01T00:00:00.000Z', result, findings: [], build: identity.build,
      control: { ...control, applied: control.kind !== 'none' },
      harness: { ...identity.harness, catalogueVersion: 1, observer: 'fixture', declaredOutcomes: expected.declared,
        autoProgress, adapter: { kind: 'default', fields: [], digest: null } },
      steps: [{ index: 0, run: 'clean', phase: 'stimulus', action: 'place_order', expectedAnchor: null, observedAnchors: [],
        path: checkoutPath, clientBuild, elapsedMs: 1, ledger: null,
        commands: [{ operation: 'create', ordinal: 0, key: { present: true, sameAs: null } }] }],
      checkoutCreates: [{ path: checkoutPath, build: clientBuild }],
      stimulus: { create: 1 }, durations: { totalMs: 1, byPhase: {} },
    };
    const judged = judgeStorefrontVerdict(expected, row, { runId, scenario, width, proof: { ...proof, configuration: profile }, identity, tier });
    if (!judged.ok) {
      throw new FixtureDiagnostic('starter_owned_fixture_support_verdict',
        `The supporting verdict for ${fixtureSlotKey(slot)} failed judgement: ${judged.reason}.`,
        'The supporting verdict does not match the installed fixture proof.',
        'Check its build identity, control and recorded outcome against the declared slot.');
    }
    await writeStorefrontVerdict(app, row);
    await recordStorefrontRun(app, supportTag, { runId, scenario, width, tier, configuration: profile });
  }

  const check = async withRejection => {
    const { storefront } = await verify();
    const flow = storefront.flows.find(item => item.id === continuationId);
    const fixture = flow.proven.tiers.find(item => item.id === tier);
    const present = new Map(fixture.present.map(item => [fixtureSlotKey(item), item]));
    const invalid = [...slots].filter(([key, { result }]) => {
      const row = present.get(key);
      const rejectedSlot = withRejection && key === plantedKey;
      return row?.freshness !== 'current' || row.result !== (rejectedSlot ? 'failed' : result) || Boolean(row.refusal) !== rejectedSlot;
    }).map(([key]) => key);
    const extra = [...present.keys()].filter(key => !slots.has(key));
    if (fixture.state !== (withRejection ? 'unmet' : 'met') || invalid.length || extra.length || fixture.present.length !== slots.size) {
      const observed = `${fixture.state}; invalid or missing slots: ${invalid.join(', ') || 'none'}; unexpected slots: ${extra.join(', ') || 'none'}.`;
      if (withRejection) {
        throw new FixtureDiagnostic('starter_owned_fixture_rejected_verification_credit', observed,
          'Installed verification did not give the newer wrong-build rejection precedence in exactly its slot.',
          'Check the restored rejection and the effective verdict for each slot in lifecycle.mjs verify --json.');
      }
      throw new FixtureDiagnostic('starter_owned_fixture_support_not_credited', observed,
        'Installed verification did not credit the full set of current supporting fixture verdicts.',
        'Check the listed slots, their retained verdicts and run manifests in lifecycle.mjs verify --json.');
    }
    return present;
  };
  const basename = storefrontVerdictBasename(rejected);
  const rejectedPath = join(app, storefrontVerdictDirectory, basename);
  const saved = await mkdtemp(join(dirname(app), 'owned-fixture-rejection-'));
  const savedPath = join(saved, basename);
  await rename(rejectedPath, savedPath);
  try { await check(false); }
  finally { await rename(savedPath, rejectedPath); }

  const refusal = (await check(true)).get(plantedKey).refusal;
  if (!refusal?.observed.startsWith('failed —') || !refusal.cause.includes('clients_mismatch') ||
    !refusal.fix.includes('serving build') || !refusal.recheck.includes('proof:fixture'))
    throw new Error('starter_owned_fixture_rejected_verification_diagnostic');
}

/** Run the documented owned-submit witness against the installed starter. */
export async function proveOwnedFixtureCheckout(app, run) {
  const relative = 'owned/storefront-proof.json';
  const proofPath = join(app, relative);
  const shipped = JSON.parse(await readFile(proofPath, 'utf8'));
  const checkout = '/configure/fixture';
  const unit = join(app, 'owned/client');
  await cp(join(root, 'examples/neutral-store/test/fixtures/client-unit'), unit, { recursive: true });
  for (const file of ['vite.config.mjs.txt', ...(await readdir(join(unit, 'src'))).map(name => join('src', name))].filter(name => name.endsWith('.txt')))
    await copyFile(join(unit, file), join(unit, file.slice(0, -'.txt'.length)));
  const requireExit = async (label, file, args, expected, pattern, environment) => {
    const { status, output } = await run(file, args, environment);
    if (status !== expected || pattern && !pattern.test(output)) {
      const observed = status === expected ? 'The expected diagnostic was missing.' : `The command exited with ${status}; expected ${expected}.`;
      throw new FixtureDiagnostic(`starter_owned_fixture_${label}`, observed,
        'The installed command did not produce the exit or diagnostic required by the owned checkout witness.',
        'Check the selected fixture scenario and its command status and diagnostics.');
    }
    return output;
  };
  await requireExit('install', 'npm', ['--prefix', 'owned/client', 'ci', '--ignore-scripts', '--no-audit', '--fund=false'], 0);
  const declare = async (entry, ownedCheckout = true) => {
    const proof = structuredClone(shipped);
    const client = { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'] };
    proof.host = { client };
    if (ownedCheckout) {
      proof.routes.surfaces.checkout = entry === undefined ? '/configure/checkout' : checkout;
      proof.host.surfaceClients = { checkout: 'owned' };
      if (entry !== undefined) {
        proof.routes.selectionEntry.one_time = entry;
        proof.host.selectionEntryClients = { one_time: 'owned' };
      }
    } else {
      proof.routes.surfaces.cart = checkout;
      proof.routes.selectionEntry = { one_time: entry, subscription: checkout };
      proof.host.surfaceClients = { cart: 'owned' };
    }
    await writeFile(proofPath, JSON.stringify(proof));
  };
  const duplicate = ['--scenario', 'duplicate_submit', '--width', '1280'];
  const runBrowser = async (label, expected, pattern) => {
    const tag = randomBytes(12).toString('hex');
    await requireExit(label, process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--project', 'fixture_preview',
      '--grep', 'storefront proof duplicate_submit at 1280$', 'browser/storefront-runner.spec.ts'], expected, pattern,
    { OPENLUP_STOREFRONT_FIXTURE_ONLY: '1', OPENLUP_STOREFRONT_PROOF_RUN: tag });
    const directory = join(app, storefrontVerdictDirectory);
    const { runId } = JSON.parse(await readFile(join(directory, `run-${tag}.json`), 'utf8'));
    return JSON.parse(await readFile(join(directory, `duplicate_submit.1280.${runId}.json`), 'utf8'));
  };
  const assertVerdict = (row, result, code) => {
    if (row.result !== result || code && !row.findings.some(item => item.code === code)) {
      throw new FixtureDiagnostic('starter_owned_fixture_verdict',
        `The fixture verdict was ${row.result}; expected ${result}${code ? ` with ${code}` : ''}.`,
        'The recorded checkout result or finding differs from the witness expectation.',
        'Check the fixture verdict and the browser actions that produced it.');
    }
  };

  await declare(undefined);
  await requireExit('build', 'npm', ['run', 'build'], 0);
  assertVerdict(await runBrowser('mixed_client', 1, /checkout_client_mismatch.*\/checkout.*\/configure\/checkout/u), 'failed', 'checkout_client_mismatch');

  const directory = join(app, storefrontVerdictDirectory);
  const history = await mkdtemp(join(dirname(app), 'owned-fixture-history-'));
  await rename(directory, join(history, 'mixed-client'));
  await declare(checkout + '?leave-owned=1', false);

  const rejected = await runBrowser('wrong_build', 1, /clients_mismatch/u);
  assertVerdict(rejected, 'failed', 'clients_mismatch');
  await proveRetainedFixtureHistory(app, rejected, async () =>
    JSON.parse(await requireExit('verify', process.execPath, ['lifecycle.mjs', 'verify', '--json'], 1)));
  await requireExit('verify_text', process.execPath, ['lifecycle.mjs', 'verify'], 1, /Observed: failed — .*duplicate_submit.*\nCause: .*clients_mismatch/u);

  await declare(checkout);
  await requireExit('owned_submit', 'npm', ['run', 'proof:fixture', '--', ...duplicate], 0, /1 safety_only/u);
  await declare(checkout + '?broken-submit=1');
  const broken = await runBrowser('broken_submit', 1, /checkout_create_missing.*owned checkout submit handler/u);
  assertVerdict(broken, 'failed', 'checkout_create_missing');
  if (broken.steps.some(step => step.commands.some(command => command.operation === 'create')))
    throw new Error('starter_owned_fixture_broken_submit_sent_create');

  await declare('/configure/sibling');
  assertVerdict(await runBrowser('sibling', 1, /checkout_client_mismatch.*\/configure\/sibling.*\/configure\/fixture/u), 'failed', 'checkout_client_mismatch');
  await declare(checkout + '?frame-submit=1');
  assertVerdict(await runBrowser('child_frame', 1, /checkout_client_mismatch.*no unambiguous main-frame/u), 'failed', 'checkout_client_mismatch');

  const managedIndex = await readFile(join(app, 'dist/index.html'), 'utf8');
  const script = /<script[^>]+src="\/([^"]+)"/u.exec(managedIndex)?.[1];
  if (!script) throw new Error('starter_owned_fixture_managed_entry_missing');
  await writeFile(join(app, 'dist', script), 'throw new Error("managed submit control");');
  await declare(checkout);
  const healthy = await runBrowser('owned_only', 0);
  assertVerdict(healthy, 'safety_only');
  if (!healthy.steps.some(step => step.ledger?.orders === 1) ||
    !healthy.checkoutCreates?.some(create => create.path === checkout && create.build?.startsWith('owned:')))
    throw new Error('starter_owned_fixture_checkout_evidence_missing');
}

// The inline starter argument accepts only neutral_store. Cloned proof databases
// use the host's private file option. The password stays in the child environment.
export async function browserDatabaseArgs(scratch, connection) {
  if (connection.pathname === '/neutral_store') return ['--database-url', connection.href];
  const file = join(scratch, `browser-db-${randomBytes(8).toString('hex')}`);
  await writeFile(file, connection.href, { mode: 0o600, flag: 'wx' });
  return ['--database-url-file', file];
}

// Copy the pristine install before either build. A fresh module graph keeps the ordinary seed on its original policy.
export async function prepareMixedPurchase(app, mixed) {
  await cp(app, mixed, { recursive: true, verbatimSymlinks: true });
  const edit = async (file, before, after) => {
    const path = join(mixed, 'owned', file);
    const source = await readFile(path, 'utf8');
    if (!source.includes(before)) throw new Error(`starter_browser_mixed_profile_missing: ${file}`);
    await writeFile(path, source.replace(before, after));
  };
  await edit('store.config.ts', 'freeShippingFromMinor: 1000', 'purchaseSelectionVersion: 2, freeShippingFromMinor: 6000');
  await edit('quote.config.ts', 'enabled: true', 'enabled: false');
  await edit('renewal.config.ts', 'enabled: false', 'enabled: true');
  await edit('renewal.config.ts', "initial: 'declined'", "initial: 'succeeded'");
}

const mixedScenarios = ['paid_pending_activation', 'price_changed', 'disclosures_and_consent'];
export function mixedPurchaseSelection(scaffold) {
  const title = `${scaffold ? 'owned client: ' : ''}mixed checkout renews just the recurring unit twice`;
  const proofTitles = mixedScenarios.map(id => `storefront proof ${id} at 1280`);
  // Include the spec name so the managed selection cannot also pick up the owned title and its skip.
  const selection = ['--project=supplements', 'browser/checkout-expected-total.spec.ts', 'browser/storefront-runner.spec.ts',
    '--grep', `(?:checkout-expected-total\\.spec\\.ts ${title}|${proofTitles.join('|')})$`];
  return { selection, requiredTitles: [title, ...proofTitles] };
}

// The kit judges the build, controls and observed totals. Bind its accepted verdict to this specific v2 example.
export function assertMixedPurchaseEvidence(client, { scenario, purchaseEvidence: evidence }) {
  if (evidence?.schemaVersion !== 2 || evidence.client !== client || evidence.cadenceDays !== 28 ||
    !isDeepStrictEqual(evidence.lines, [
      { lineKey: 'a', mode: 'subscription', sku: 'ASTER-DAWN-60', quantity: 1 },
      { lineKey: 'b', mode: 'one_time', sku: 'ASTER-DAWN-60', quantity: 1 },
      { lineKey: 'c', mode: 'one_time', sku: 'ASTER-NOON-60', quantity: 1 },
    ]) || (scenario === 'paid_pending_activation' && evidence.renewals?.length !== 2))
    throw new Error('starter_browser_mixed_evidence_missing');
}

async function proveMixedPurchase({ apps, command, env, startHost, image, name, localImage, privateValues }) {
  for (const [client, app] of Object.entries(apps)) {
    const kit = await import(pathToFileURL(join(app, 'browser/storefront-proof-kit.ts')).href);
    const { storefrontScenarios } = await import(installedPlatformEntry(app, 'storefront/testing').href);
    const scenarios = storefrontScenarios.filter(({ id }) => mixedScenarios.includes(id));
    const scaffold = client === 'owned';
    if (scaffold) await command(process.execPath, ['lifecycle.mjs', 'scaffold', 'client'], app, env);
    await command('npm', ['run', 'build'], app, env);
    await writeBrowserFixtures(app, [await startHost(client)]);
    const tag = randomBytes(12).toString('hex');
    const { selection, requiredTitles } = mixedPurchaseSelection(scaffold);
    await runRequiredBrowserWitness({
      label: `${client} mixed purchase`, report: join(app, '.context/care-browser', browserReportName),
      requiredTitles, count: requiredTitles.length, privateValues,
      recheck: `Rerun the starter browser command with --groups ${storefrontProofGroupIndex}.`,
      run: () => command('docker', [...browserArguments(app, image, name, localImage, tag, { scaffold, checkout: true }), ...selection]),
    });
    // The --checkout driver can otherwise silently fall back to a passing single-mode proof.
    const proof = await kit.readStorefrontProof(app);
    const result = await kit.storefrontProofReport(app, tag, { proof, scenarios, playwrightExit: 0, checkout: true });
    if (result.exitCode || result.verdictFiles.length !== mixedScenarios.length) throw new Error('starter_browser_mixed_proof_failed');
    for (const file of result.verdictFiles) {
      assertMixedPurchaseEvidence(client, JSON.parse(await readFile(join(app, storefrontVerdictDirectory, file), 'utf8')));
    }
  }
}

async function proveMixedPostgresCheckout(app, scratch, startHost, run) {
  const path = join(app, 'owned/storefront-proof.json');
  const original = await readFile(path);
  const proof = JSON.parse(original);
  proof.routes.surfaces.checkout = '/configure/checkout';
  proof.host = {
    ...proof.host,
    client: { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'] },
    surfaceClients: { checkout: 'owned' },
  };
  const unit = join(app, 'owned/client');
  // The negative control must never replace a mounted directory or enter the managed readiness replay.
  const verdicts = await mkdtemp(join(scratch, 'mixed-checkout-'));
  try {
    await mkdir(join(unit, 'dist'), { recursive: true });
    await writeFile(join(unit, 'dist/index.html'), '<!doctype html><title>Checkout without a submit handler</title>');
    await writeFile(path, JSON.stringify(proof));
    await writeBrowserFixtures(app, [await startHost()]);
    const tag = randomBytes(12).toString('hex');
    await run(tag, verdicts);
    const { runId } = JSON.parse(await readFile(join(verdicts, `run-${tag}.json`), 'utf8'));
    const row = JSON.parse(await readFile(join(verdicts, `duplicate_submit.1280.${runId}.json`), 'utf8'));
    if (row.result !== 'failed' || !row.findings.some(item =>
      item.code === 'checkout_client_mismatch' && item.observed.includes('/checkout (managed:') &&
      item.observed.includes('/configure/checkout (owned:')))
      throw new Error('starter_browser_mixed_checkout_attribution_failed');
  } finally {
    await writeFile(path, original);
    await rm(unit, { recursive: true, force: true });
  }
}

export function proveIncompleteStarterLock(application, prepare, run) {
  const lockfile = join(application, 'package-lock.json');
  const commands = [];
  let incomplete, refusal;
  assert.throws(() => prepare((file, args, cwd) => {
    if (file !== 'npm' || cwd !== application) return run(file, args, cwd);
    commands.push(args[0]);
    if (commands.length === 1) {
      const lock = JSON.parse(readFileSync(lockfile, 'utf8'));
      assert(Object.hasOwn(lock.packages, 'node_modules/react'), 'The prepared lock must include React');
      delete lock.packages['node_modules/react'];
      incomplete = JSON.stringify(lock) + '\n';
      writeFileSync(lockfile, incomplete);
    }
    try { return run(file, args, cwd); }
    catch (error) {
      if (commands.length === 1) refusal = error;
      throw error;
    }
  }), /candidate_install exit=1 reason=npm_install_failed/u, 'Candidate install must refuse the incomplete lock');
  assert.deepEqual(commands, ['ci'], 'Candidate installation must never retry with npm install');
  assert.equal(refusal?.status, 1);
  assert.match(refusal.stderr, /Missing: react@[^\s]+ from lock file/u);
  assert.equal(readFileSync(lockfile, 'utf8'), incomplete, 'A refused install must leave the lock intact');
}

export async function runStarterBrowser(options) {
  const { default: pg } = await import('pg');
  const started = performance.now(), outputs = [], privateValues = [];
  let phase = 'inputs', image, failure;
  const cancellation = new AbortController();
  const interrupt = () => cancellation.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const command = async (file, args, cwd = root, env = processEnvironment, timeout = browserCommandTimeoutMs, expectedExit = 0) => {
    let result;
    try {
      result = await execute(file, args, { cwd, env, timeout, maxBuffer: 32 * 1024 * 1024, signal: cancellation.signal });
    } catch (error) {
      outputs.push(error.stdout ?? '', error.stderr ?? '');
      if (error.code === expectedExit) return error.stdout;
      if (phase === 'journeys') {
        const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
        const locations = [...new Set(output.match(/\[(?:supplements|coffee)\] › (?:browser\/)?(?:journey|acquisition|catalogue-products)\.spec\.ts:\d+:\d+/gu) ?? [])];
        const codes = [...new Set(output.match(/\b(?:starter|acquisition)_[a-z_]+\b/gu) ?? [])];
        const counts = output.match(/\b\d+ (?:passed|skipped|failed|did not run)\b/gu) ?? [];
        console.error(`Starter browser failures: ${locations.join('; ') || 'see selected specs'}; codes: ${codes.join(', ') || 'none'}; counts: ${counts.join(', ') || 'incomplete'}`);
      }
      throw new Error(`starter_browser_${phase}_failed`, { cause: error });
    }
    outputs.push(result.stdout, result.stderr);
    if (expectedExit !== 0) throw new Error('starter_browser_expected_exit_missing');
    return result.stdout;
  };
  try {
    await withConnectionCleanup(async (defer, guard, recordLoss) => {
      const { readCurrentPackManifest, assertInstalledPackages } = await import('./packages/pack-manifest-input.ts');
      const commit = (await command('git', ['rev-parse', 'HEAD'])).trim();
      if (options.commit !== commit) throw new Error('starter_browser_candidate_mismatch');
      const packs = readCurrentPackManifest(root, options.manifest, options.commit);
      if (options.tier !== 'fixture') {
        phase = 'image';
        image = await resolveBrowserImage(undefined, options.localImage);
        console.log(`Starter browser image: ${image}`);
        console.log(`Starter browser image resolution: ${Math.round(performance.now() - started)} ms`);
      }
      phase = 'application';
      // Keep host and container proofs on the same client builds even when TMPDIR is a symlink.
      const scratch = await mkdtemp(join(await realpath(tmpdir()), 'starter-browser-'));
      defer(() => rm(scratch, { recursive: true, force: true }));
      let app = join(scratch, 'app');
      // Keep each proof host's client, receipts and verdicts stable for its whole lifetime.
      const mixedApps = { managed: join(scratch, 'mixed-managed'), owned: join(scratch, 'mixed-owned') };
      defer(async () => {
        // Scan credentials from failed journeys too, before deleting the private fixture.
        for (const state of [app, ...Object.values(mixedApps), ...browserJourneyGroups.flatMap((_, index) => [String(index), `${index}-retry`].flatMap(directory =>
          ['supplements', 'coffee'].map(id => join(app, '.context/care-browser', directory, id))))]) {
          const capture = join(state, '.context/captured-messages');
          try {
            for (const file of await readdir(capture)) {
              const contents = await readFile(join(capture, file), 'utf8');
              for (const line of contents.split('\n').filter(Boolean)) {
                const message = JSON.parse(line);
                privateValues.push(...capturePrivateValues(message));
              }
            }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      });
      // Hosts and extracted npm commands receive no ambient database or cloud credentials.
      const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'TZ', 'CI']
        .filter(key => processEnvironment[key] !== undefined).map(key => [key, processEnvironment[key]]));
      const installStarted = performance.now();
      const fixtureParts = options.tier === 'fixture'
        ? (options.fixturePart === 'all' || options.fixturePart === undefined ? FIXTURE_PARTS : [options.fixturePart])
        : [];
      const fixturePhases = new Set(fixtureParts.flatMap(part => FIXTURE_PART_PHASES[part]));
      if (options.tier === 'fixture') {
        const { prepareStarterCandidate } = await import('./packages/exact-set-qualification.mjs');
        const run = (file, args, cwd = root) =>
          execFileSync(file, args, { cwd, env, encoding: 'utf8', timeout: browserCommandTimeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
        if (fixturePhases.has('incomplete_lock')) {
          phase = 'incomplete_lock';
          const incomplete = join(scratch, 'incomplete-lock');
          proveIncompleteStarterLock(join(incomplete, 'application'),
            invoke => prepareStarterCandidate(commit, options.manifest, incomplete, invoke), run);
          console.log('Starter fixture install refused an incomplete lock without retry');
        }
        phase = 'application';
        const prepared = prepareStarterCandidate(commit, options.manifest, scratch, run);
        app = prepared.application;
        console.log(`Starter fixture candidate lock ${prepared.receipt.buildContextLockfileSha256}`);
      } else {
        await command(process.execPath, ['examples/neutral-store/extract.mjs', app], root, env);
        for (const name of ['core', 'outbox', 'platform']) {
          const artifact = packs.get(`@openlup/${name}`);
          if (!artifact) throw new Error('starter_browser_package_missing');
          await copyFile(artifact.path, join(app, 'artifacts', `openlup-${name}.tgz`));
        }
        await command('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--prefer-offline', '--no-audit', '--fund=false'], app, env);
      }
      assertInstalledPackages(app, ['@openlup/core', '@openlup/outbox', '@openlup/platform']);
      if (options.tier === 'fixture') {
        const fixtureCatalogue = fixturePhases.has('fixture_states')
          ? await readInstalledFixtureCatalogue(app)
          : undefined;
        console.log(`Starter fixture install: ${Math.round(performance.now() - installStarted)} ms`);
        phase = 'fixture_browser_download';
        const downloadStarted = performance.now();
        await command(process.execPath, ['node_modules/@playwright/test/cli.js', 'install', 'chromium', '--only-shell'], app, env);
        console.log(`Starter fixture browser download: ${Math.round(performance.now() - downloadStarted)} ms`);
        const report = join(app, '.context', browserReportName);
        if (fixturePhases.has('application_client')) {
          phase = 'fixture_proof';
          const empty = await purchaseReadiness(app, command, env);
          if (empty.proof !== 'not_run' || empty.proven.state !== 'not_run' ||
            empty.proven.tiers.some(tier => tier.present.length)) throw new Error('starter_browser_unbuilt_fixture_credited');
          phase = 'application_client';
          const applicationProof = await command(process.execPath, ['--test',
            join(root, 'examples/neutral-store/test/application-client.proof.mjs')], app, env);
          scanPrivateOutput(applicationProof, privateValues);
          console.log(applicationProof.trim());
        }
        if (fixturePhases.has('fixture_proof')) {
          phase = 'fixture_proof';
          let failedReport, commandFailure;
          try {
            await command('npm', ['run', 'proof:fixture'], app, { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: report }, fixtureProofTimeoutMs);
          } catch (error) {
            failedReport = report;
            if (!cancellation.signal.aborted) commandFailure = error.cause;
            throw error;
          } finally {
            await reportFixtureProof(outputs.slice(-2).join('\n'), privateValues, failedReport, console.log, commandFailure);
          }
          await assertOrdinaryFixtureReadiness(app, command, env);
        }
        if (fixturePhases.has('fixture_states')) {
          phase = 'fixture_states';
          await runFixtureStateWitness(fixtureCatalogue, {
            report, privateValues,
            run: () => command(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', fixtureStatesSpec,
              '--retries=0', '--reporter=dot,json', '--output=.context/fixture-state-results'], app,
            { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: report }),
          });
        }
        if (fixturePhases.has('owned_exclusive_review')) {
          phase = 'owned_exclusive_review';
          const ownedExample = join(scratch, 'storefront-fixture-ui');
          const exampleSource = join(root, 'examples/storefront-fixture-ui');
          await mkdir(ownedExample);
          for (const file of ['index.html', 'main.jsx', 'styles.css', 'checkout.js', 'exclusive-fixture-host.js',
            'playwright.config.js', 'storefront-adapter.js', 'storefront-proof.json', 'storefront.spec.js']) {
            await copyFile(join(exampleSource, file), join(ownedExample, file));
          }
          const examplePackage = JSON.parse(await readFile(join(exampleSource, 'package.template.json'), 'utf8'));
          for (const name of ['core', 'platform']) {
            const artifact = relative(ownedExample, join(app, 'artifacts', `openlup-${name}.tgz`));
            examplePackage.dependencies[`@openlup/${name}`] = `file:${artifact}`;
          }
          await writeFile(join(ownedExample, 'package.json'), JSON.stringify(examplePackage));
          await command('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--fund=false'], ownedExample, env);
          assertInstalledPackages(ownedExample, ['@openlup/core', '@openlup/platform']);
          await command('npm', ['run', 'build'], ownedExample, env);
          await runRequiredBrowserWitness({
            label: 'owned exclusive review', report, requiredTitles: ownedExclusiveReviewTests, count: ownedExclusiveReviewTests.length, privateValues,
            recheck: 'Run the React fixture storefront spec against the installed starter.',
            run: () => command(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', 'storefront.spec.js',
              '--grep', 'exclusive review displays supplied tax and revalidates assent', '--retries=0', '--reporter=dot,json'], ownedExample,
            { ...env, OPENLUP_FIXTURE_STARTER: app, PLAYWRIGHT_JSON_OUTPUT_FILE: report }),
          });
        }
        if (fixturePhases.has('scaffold_fixture_proof')) {
          phase = 'scaffold_fixture_proof';
          const declaration = join(app, 'owned/storefront-proof.json');
          const shippedDeclaration = await readFile(declaration);
          if (fixturePhases.has('fixture_proof')) {
            await rename(join(app, storefrontVerdictDirectory), join(scratch, 'managed-fixture-verdicts'));
          }
          const evidence = await proveScaffoldFixture(app, async (file, args, extraEnv) => {
            const fixtureReport = extraEnv?.PLAYWRIGHT_JSON_OUTPUT_FILE;
            let output;
            try {
              output = await command(file, args, app, { ...env, ...extraEnv }, fixtureProofTimeoutMs);
            } catch (error) {
              if (fixtureReport) await reportFixtureProof(outputs.slice(-2).join('\n'), privateValues, fixtureReport, console.log, error.cause);
              if (typeof error.cause?.code !== 'number') throw error;
              return { status: error.cause.code, output: error.cause.stdout ?? '' };
            }
            if (fixtureReport) await reportFixtureProof(output, privateValues);
            return { status: 0, output };
          });
          console.log(`Starter scaffold live preview and fixture proof PASS (${evidence.slots} verdicts): ${JSON.stringify(evidence.builds)}`);
          await rename(join(app, 'owned/client'), join(scratch, 'scaffold-client'));
          await rename(join(app, storefrontVerdictDirectory), join(scratch, 'scaffold-fixture-verdicts'));
          await writeFile(declaration, shippedDeclaration);
        }
        if (fixturePhases.has('owned_fixture_checkout')) {
          phase = 'owned_fixture_checkout';
          await proveOwnedFixtureCheckout(app, async (file, args, additions) => {
            try {
              const output = await command(file, args, app, { ...env, ...additions }, fixtureProofTimeoutMs);
              return { status: 0, output };
            } catch (error) {
              return { status: error.cause?.code, output: `${error.cause?.stdout ?? ''}
${error.cause?.stderr ?? ''}` };
            }
          });
          console.log('Starter owned fixture checkout and retained verdict PASS');
        }
        return;
      }
      const proveReadiness = !options.groups || options.groups.includes(storefrontProofGroupIndex);
      if (proveReadiness) {
        for (const target of Object.values(mixedApps)) await prepareMixedPurchase(app, target);
      }
      await command('npm', ['run', 'build'], app, env);
      const installed = createRequire(join(app, 'package.json'));
      const migrations = await import(pathToFileURL(installed.resolve('@openlup/platform/migrations')).href);
      const { applyDemoSeed, demonstrationMarker, provisionDemonstrationPublicationPassword } = await import(pathToFileURL(join(app, 'installation/install.ts')).href);
      const { readStarterCatalogueRules } = await import(pathToFileURL(join(app, 'host/editor-catalogue.ts')).href);
      const catalogueRules = readStarterCatalogueRules();
      const { configurations, selectConfiguration } = await import(pathToFileURL(join(app, 'owned/store.config.ts')).href);
      const proofKit = pathToFileURL(join(app, 'browser/storefront-proof-kit.ts')).href;
      if (proveReadiness) {
        const path = join(app, 'owned/storefront-proof.json');
        const file = JSON.parse(await readFile(path, 'utf8'));
        await writeFile(path, JSON.stringify({ ...file, widths: [320, 1280] }));
      }
      const proof = await readSelectedStorefrontProof(app, options.groups, async path => (await import(proofKit)).readStorefrontProof(path));
      await mkdir(join(app, '.context'), { mode: 0o700 });
      let fixtureActivationPath;
      if (proveReadiness) {
        phase = 'fixture_readiness';
        await command('npm', ['run', 'build:fixture'], app, env);
        const directory = join(app, storefrontVerdictDirectory);
        await mkdir(directory, { mode: 0o700 });
        const tag = randomBytes(12).toString('hex');
        const name = `starter-browser-fixture-${tag}`;
        defer(async () => {
          try { await execute('docker', ['rm', '-f', '-v', name], { timeout: 30000 }); }
          catch (error) { if (!/No such container/iu.test(error.stderr ?? '')) throw new Error('starter_browser_container_cleanup_failed'); }
        });
        const args = browserContainerArguments(app, image, name, options.localImage, [
          '--mount', `type=bind,src=${directory},dst=/app/${storefrontVerdictDirectory}`,
          '-e', 'OPENLUP_STOREFRONT_FIXTURE_ONLY=1', '-e', `OPENLUP_STOREFRONT_PROOF_RUN=${tag}`,
        ]);
        await command('docker', [...args, 'node', 'node_modules/@playwright/test/cli.js', 'test', '--output=/tmp/test-results',
          'browser/storefront-runner.spec.ts', '--grep', 'storefront proof (lost_response_reload|duplicate_submit|lost_response_edited_payload|paid_pending_activation) ']);
        const { readStorefrontRunManifest } = await import(proofKit);
        const runs = await readStorefrontRunManifest(app, tag, 'fixture_preview');
        const activation = runs.find(row => row.scenario === 'paid_pending_activation' && row.width === 320);
        if (!activation) throw new Error('starter_browser_fixture_activation_missing');
        fixtureActivationPath = join(directory, `${activation.scenario}.${activation.width}.${activation.runId}.json`);
      }
      await runBrowserGroups((groupIndex, selection, attempt) =>
          withCleanup(async defer => {
            const suffix = randomBytes(6).toString('hex'), hosts = [];
            const restartKeys = [];
            let startMixedProofHost;
            const phaseTimes = {};
            let phaseStarted = performance.now(), timedPhase = 'setup';
            // Each phase's own duration in this group; the journeys entry is the Playwright command alone.
            const timed = next => {
              phaseTimes[timedPhase] = (phaseTimes[timedPhase] ?? 0) + Math.round(performance.now() - phaseStarted);
              phase = timedPhase = next; phaseStarted = performance.now();
            };
            // A retry starts from fresh host state so no earlier capture can satisfy it.
            const stateDirectory = attempt > 1 ? `${groupIndex}-retry` : String(groupIndex);
            for (const configuration of browserGroupConfigurations(groupIndex, proof?.configuration, Object.keys(configurations))) {
              timed(`postgres_${configuration}`);
              const postgres = await acquireStarterPostgres(defer);
              cancellation.signal.throwIfAborted();
              privateValues.push(postgres.password);
              const bootstrap = guard(new pg.Client({ connectionString: postgres.connectionString, connectionTimeoutMillis: 5000 }));
              defer(() => bootstrap.end());
              await bootstrap.connect();
              const installRole = 'starter_install', runtimeRole = 'starter_runtime', restoreRole = 'starter_restore';
              const password = randomBytes(32).toString('hex');
              privateValues.push(password);
              for (const [role, privileges] of [[installRole, 'INHERIT SUPERUSER'], [runtimeRole, 'NOINHERIT NOSUPERUSER'], [restoreRole, 'NOINHERIT NOSUPERUSER']]) {
                await bootstrap.query(`CREATE ROLE ${role} LOGIN ${privileges} NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
              }
              timed(`install_${configuration}`);
              const database = 'neutral_store';
              await bootstrap.query(`CREATE DATABASE ${database} OWNER ${installRole}`);
              await bootstrap.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`);
              const installUrl = `postgresql://${installRole}:${password}@127.0.0.1:${postgres.port}/${database}`;
              const selection = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres', migrationLogin: installRole, runtimeLogin: runtimeRole, restoreLogin: restoreRole };
              const { first, repeat } = await withCleanup(async release => {
                const migrationPool = guard(new pg.Pool({ connectionString: installUrl,
                  options: migrations.qualifiedPostgresStartupOptions(selection), connectionTimeoutMillis: 5000 }));
                release(() => migrationPool.end());
                const runner = migrations.createPlatformPostgresMigrationRunner({ connectionString: installUrl }, { installation: selection, poolFactory: () => migrationPool });
                const first = await runner.apply(), repeat = await runner.apply(), status = await runner.status();
                if (repeat.applied.length || status.pending.length) throw new Error('starter_browser_migration_replay_failed');
                return { first, repeat };
              });
              console.log(`Starter ${configuration} migrations: ${first.applied.length}; repeat: ${repeat.applied.length}; elapsed: ${Math.round(performance.now() - started)} ms`);
              if (groupIndex === storefrontProofGroupIndex) {
                // Clone before the default campaign is installed. Both buyers start from the same fresh seed.
                timed('seed_mixed');
                await bootstrap.query(`CREATE DATABASE mixed_managed TEMPLATE ${database} OWNER ${installRole}`);
                await bootstrap.query(`COMMENT ON DATABASE mixed_managed IS '${demonstrationMarker}'`);
                const owner = guard(new pg.Client({ connectionString: new URL('/mixed_managed', installUrl).href, connectionTimeoutMillis: 5000 }));
                await owner.connect();
                try {
                  const { selectConfiguration } = await import(pathToFileURL(join(mixedApps.managed, 'owned/store.config.ts')).href);
                  const { applyDemoSeed } = await import(pathToFileURL(join(mixedApps.managed, 'installation/install.ts')).href);
                  await applyDemoSeed(selectConfiguration('supplements'), { connection: owner, installRole, runtimeRole, catalogueRules });
                } finally { await owner.end(); }
                await bootstrap.query(`CREATE DATABASE mixed_owned TEMPLATE mixed_managed OWNER ${installRole}`);
                await bootstrap.query(`COMMENT ON DATABASE mixed_owned IS '${demonstrationMarker}'`);
              }
              const state = join(app, '.context/care-browser', stateDirectory, configuration);
              await mkdir(state, { recursive: true, mode: 0o700 });
              const publicationPasswordFile = join(state, 'publication-password');
              const installer = guard(new pg.Client({ connectionString: installUrl, connectionTimeoutMillis: 5000 }));
              await installer.connect();
              try {
                privateValues.push(await provisionDemonstrationPublicationPassword(installer, publicationPasswordFile));
                const seed = { connection: installer, installRole, runtimeRole, catalogueRules };
                timed(`seed_${configuration}`);
                await applyDemoSeed(selectConfiguration(configuration), seed);
                await applyDemoSeed(selectConfiguration(configuration), seed);
              } finally { await installer.end(); }
              if (browserGroupNeedsCatalogueTemplate(groupIndex))
                await bootstrap.query(`CREATE DATABASE catalogue_browser_template TEMPLATE ${database} OWNER ${installRole}`);
              timed('runtime');
              const runtimeUrl = `postgresql://${runtimeRole}@127.0.0.1:${postgres.port}/${database}`;
              const runtime = guard(new pg.Client({ host: '127.0.0.1', port: postgres.port, database, user: runtimeRole, password, connectionTimeoutMillis: 5000 }));
              await runtime.connect();
              try {
                const { rows } = await runtime.query('SELECT session_user,current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user');
                if (rows[0]?.session_user !== runtimeRole || rows[0]?.current_user !== runtimeRole || rows[0]?.rolsuper !== false || rows[0]?.rolbypassrls !== false) throw new Error('starter_browser_runtime_role_required');
              } finally { await runtime.end(); }
              const key = randomBytes(32).toString('base64url');
              privateValues.push(key);
              const keyFile = join(scratch, `${groupIndex}-${configuration}-key.json`);
              await writeFile(keyFile, JSON.stringify({ current: key }), { mode: 0o600 });
              if (groupIndex === storefrontProofGroupIndex) restartKeys.push({ keyFile, state });
              const startHost = async mixedClient => {
                const port = await freePort(), baseURL = `http://127.0.0.1:${port}`;
                const target = mixedClient ? `/mixed_${mixedClient}` : `/${database}`;
                const connection = new URL(target, runtimeUrl);
                const child = spawn(process.execPath, ['--experimental-strip-types', join(mixedClient ? mixedApps[mixedClient] : app, 'host/server.ts'), '--configuration', configuration,
                  '--port', String(port), '--listen', '127.0.0.1', ...await browserDatabaseArgs(scratch, connection), '--quote-acceptance-key-file', keyFile,
                  ...(mixedClient ? [] : ['--catalogue-publication-password-file', publicationPasswordFile])],
                { cwd: mixedClient ? mixedApps[mixedClient] : state, env: { ...env, PGPASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] });
                const exited = watchStarterHost(child, configuration, defer, recordLoss);
                let hostOutput = '';
                for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { hostOutput += String(chunk); outputs.push(String(chunk)); });
                const deadline = performance.now() + 30000;
                let ready = false;
                while (!exited() && performance.now() < deadline) {
                  cancellation.signal.throwIfAborted();
                  try {
                    const response = await fetch(`${baseURL}/api/config`, { signal: AbortSignal.timeout(1000) });
                    if (response.ok && (await response.json()).config.id === configuration) { ready = true; break; }
                  } catch { /* The host has not bound its loopback socket yet. */ }
                  await new Promise(done => setTimeout(done, 100));
                }
                if (!ready) {
                  const code = /\b(starter_[a-z_]+|ERR_[A-Z_]+)\b/u.exec(hostOutput)?.[1] ?? 'not_ready';
                  throw new Error(`starter_browser_host_${configuration}_${code}`);
                }
                connection.password = password;
                return { id: configuration, baseURL, ownerUrl: new URL(target, installUrl).href, runtimeUrl: connection.href,
                  state: mixedClient ? '/app' : `/app/.context/care-browser/${stateDirectory}/${configuration}` };
              };
              timed(`host_${configuration}`);
              hosts.push(await startHost());
              if (groupIndex === storefrontProofGroupIndex) startMixedProofHost = startHost;
            }
            await writeBrowserFixtures(app, hosts);
            const proofRun = groupIndex === storefrontProofGroupIndex ? randomBytes(12).toString('hex') : undefined;
            const name = `starter-browser-${suffix}`;
            // Registered before launch: a timed-out Docker client may leave its container running.
            defer(async () => {
              try { await execute('docker', ['rm', '-f', '-v', name], { timeout: 30000 }); }
              catch (error) { if (!/No such container/iu.test(error.stderr ?? '')) throw new Error('starter_browser_container_cleanup_failed'); }
            });
            const report = join(app, '.context/care-browser', browserReportName);
            await writeFile(report, '', { mode: 0o600 });
            let output;
            timed('journeys');
            const proofSummary = async playwrightExit => {
              if (!proofRun) return 0;
              try {
                // The summary carries no subject: the kit replaces each run's e-mail, and the private-output scan still applies.
                const kit = await import(proofKit);
                const scenarios = (await import(pathToFileURL(installed.resolve('@openlup/platform/storefront/testing')).href)).storefrontScenarios;
                const { exitCode, text } = await kit.storefrontProofReport(app, proofRun, { proof, scenarios, playwrightExit });
                outputs.push(text);
                console.log(text);
                return exitCode;
              } catch { console.error('Starter storefront proof summary unavailable'); return 1; }
            };
            const settle = () => {
              phaseTimes[timedPhase] = (phaseTimes[timedPhase] ?? 0) + Math.round(performance.now() - phaseStarted);
              console.log(`Starter browser group ${groupIndex + 1} phases: ${Object.entries(phaseTimes).map(([key, ms]) => `${key} ${ms} ms`).join(', ')}`);
            };
            // Durations are read here, before the next attempt or the scratch cleanup removes the report.
            const durations = () => reportTestDurations(report, { group: groupIndex + 1, privateValues });
            try { output = await command('docker', [...browserArguments(app, image, name, options.localImage, proofRun), ...selection], root, processEnvironment, groupCommandTimeoutMs(groupIndex)); }
            catch (error) { settle(); await durations(); await reportFailedTests(report, privateValues); await proofSummary(1); throw error; }
            settle();
            await durations();
            if (await proofSummary(0) !== 0) throw new Error('starter_browser_storefront_proof_failed');
            const counts = output.match(/\b\d+ (?:passed|skipped|failed|did not run)\b/gu) ?? [];
            if (!counts.some(count => count.endsWith(' passed'))) throw new Error('starter_browser_results_missing');
            console.log(`Starter database journeys: ${counts.join(', ')}; group ${groupIndex + 1}`);
            if (requiredDatabaseTests.has(groupIndex)) {
              const tests = testDurationSummaries(JSON.parse(await readFile(report, 'utf8')));
              if (groupIndex === storefrontProofGroupIndex) assertDatabaseQuoteParity(tests, [proof.configuration]);
              if (groupIndex === remainderGroupIndex) assertCommerceExpectations(tests, Object.keys(configurations),
                await readFile(join(app, 'owned/commerce-expectations.json'), 'utf8'));
              assertDatabaseAccountCatalogueContracts(tests, groupIndex);
            }
            if (groupIndex === catalogueProductsGroupIndex) {
              // Both specs clone catalogue_browser_template and start their own host
              // from the freshly scaffolded declaration. Never credit the managed build.
              phase = 'native_scaffold';
              await withNativeScaffold(app, scratch, command, env, async () => {
                await writeBrowserFixtures(app, [hosts[0]]);
                await runRequiredBrowserWitness({
                  label: 'owned published catalogue and address tax', report, privateValues,
                  requiredTitles: ownedCatalogueTests, count: ownedCatalogueTests.length,
                  recheck: `Rerun the starter browser command with --groups ${catalogueProductsGroupIndex}.`,
                  run: () => command('docker', [...browserArguments(app, image, name, options.localImage, undefined, { scaffold: true }),
                    'browser/catalogue-products.spec.ts', 'browser/us-exclusive-tax.spec.ts', '--grep',
                    'owned client: (?:lists and quotes|published one_time|US tax-exclusive M2-A1)'], root, processEnvironment),
                });
              });
              await writeBrowserFixtures(app, hosts);
            }
            if (startMixedProofHost) {
              phase = 'mixed_checkout';
              await proveMixedPostgresCheckout(app, scratch, startMixedProofHost, async (tag, verdictRoot) => {
                const argv = browserArguments(app, image, name, options.localImage, tag, { verdictRoot });
                try {
                  await command('docker', [...argv, '--grep', 'storefront proof duplicate_submit at 1280$', 'browser/storefront-runner.spec.ts'],
                    root, processEnvironment, browserCommandTimeoutMs);
                } catch (error) {
                  if (error.cause?.code === 1) return;
                  throw error;
                }
                throw new Error('starter_browser_mixed_checkout_passed');
              });
              phase = 'native_scaffold';
              await withNativeScaffold(app, scratch, command, env, async () => {
                await writeBrowserFixtures(app, [await startMixedProofHost()]);
                await runRequiredBrowserWitness({
                  label: 'native scaffold checkout and recovery', report,
                  requiredTitles: [...nativeScaffoldTests.map(title => `database subscription care › ${title}`), ...ownedMoneyTests],
                  count: nativeScaffoldTests.length + ownedMoneyTests.length, privateValues,
                  recheck: `Rerun the starter browser command with --groups ${storefrontProofGroupIndex}.`,
                  run: () => command('docker', [...browserArguments(app, image, name, options.localImage, undefined, { scaffold: true }),
                    'browser/acquisition.spec.ts', 'browser/checkout-expected-total.spec.ts', '--grep',
                    [...nativeScaffoldTests, ...ownedMoneyTests].join('|')], root, processEnvironment),
                });
              });
              phase = 'mixed_purchase';
              await proveMixedPurchase({ apps: mixedApps, command, env, startHost: startMixedProofHost, image, name, localImage: options.localImage, privateValues });
              // Restarts use the pristine group's fixtures.
              await writeBrowserFixtures(app, hosts);
            }
            if (proofRun) {
              phase = 'owned_restart';
              await runRequiredBrowserWitness({
                label: 'owned-client restart', report, requiredTitles: restartTests, count: restartTests.length, privateValues,
                recheck: `Rerun the starter browser command with --groups ${storefrontProofGroupIndex}.`,
                run: async () => {
                  await stageOwnedRestart(app, defer, command, env);
                  for (const { keyFile, state } of restartKeys) {
                    const restartKey = join(state, 'quote-key.json');
                    defer(() => rm(restartKey, { force: true }));
                    await copyFile(keyFile, restartKey);
                  }
                  await command('docker', [...browserArguments(app, image, name, options.localImage),
                    restartSpec, '--grep', restartTests.join('|')], root, processEnvironment);
                },
              });
            }
          }), () => cancellation.signal.aborted ? 'cancelled' : phase, options.groups, { retryJourneys: isHostedCi(processEnvironment), budgetMs: starterBrowserRetryBudgetMs(),
            reserveMs: !options.groups || options.groups.includes(catalogueUpgradeGroupIndex) ? catalogueUpgradeReserveMs : groupCleanupReserveMs });
      if (fixtureActivationPath) {
        phase = 'storefront_readiness';
        const { proven: ready, proof: capability, summary } = await purchaseReadiness(app, command, env);
        assertFixtureReadiness(ready);
        if (capability !== 'proven' || ready.state !== 'met' || ready.configurations.length !== 1 || ready.configurations[0] !== proof.configuration
          || ready.tiers.find(tier => tier.id === 'postgres_sandbox')?.state !== 'met'
          || ready.findings.length !== 0)
          throw new Error('starter_browser_combined_readiness_unmet');
        const rendered = await purchaseReadiness(app, command, env, false);
        if (!rendered.includes(summary) || !rendered.includes(activationGap))
          throw new Error('starter_browser_activation_gap_missing');
        await rm(fixtureActivationPath);
        const { proven: missing, proof: incomplete } = await purchaseReadiness(app, command, env);
        if (incomplete !== 'unmet' || missing.state !== 'unmet' || missing.tiers.find(tier => tier.id === 'fixture_preview')?.state !== 'unmet'
          || missing.tiers.find(tier => tier.id === 'postgres_sandbox')?.state !== 'met'
          || !missing.findings.some(finding => finding.observed.includes('paid_pending_activation') && finding.recheck.includes('proof:fixture')))
          throw new Error('starter_browser_fixture_activation_not_required');
        console.log('Starter storefront readiness: both tiers met, PostgreSQL gap reported, missing activation fixture refused');
      }
    });
    await runCatalogueUpgrade(options, image, async (manifest, commit, browser) => {
      cancellation.signal.throwIfAborted();
      phase = 'catalogue_upgrade';
      const { provePublishedCatalogueUpgrade } = await import('./packages/exact-set-qualification.mjs');
      provePublishedCatalogueUpgrade(manifest, commit, browser);
    });
  } catch (error) {
    failure = starterBrowserFailure(error, phase, privateValues);
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    console.log(`Starter browser total: ${Math.round(performance.now() - started)} ms (including cleanup)`);
    try { scanPrivateOutput(outputs.join('\n'), privateValues); }
    catch {
      const code = `starter_browser_private_output_detected_during_${phase}`;
      // The preview diagnostic has already been checked and contains only public labels.
      throw new Error(failure?.code === 'starter_scaffold_live_preview' ? `${failure.message}\n${code}` : code);
    }
  }
  if (failure) throw failure;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runStarterBrowser(parseArguments(process.argv.slice(2))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
