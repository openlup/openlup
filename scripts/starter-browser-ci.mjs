// Required installed starter journeys; all private command output stays in memory.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env as processEnvironment } from 'node:process';
import { getSystemErrorMap, promisify } from 'node:util';
import pg from 'pg';
import { runPostgresContainer, waitForPostgresTcpReady } from '../tests/helpers/postgresContainer.ts';
import { imageIo, imageReference, pullWithRetry, readCiImage } from './ci-image-pull.mjs';
import { browserGroupConfigurations, browserGroupNeedsCatalogueTemplate, browserJourneyGroups, remainderGroupIndex, storefrontProofGroupIndex } from '../examples/neutral-store/browser-groups.mjs';
import { isHostedCi, reportFlakyRetries } from './ci-flaky-retry.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const execute = promisify(execFile);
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
  const names = new Map([['--manifest', 'manifest'], ['--expected-commit', 'commit'], ['--local-image', 'localImage'], ['--groups', 'groups']]);
  for (let index = 0; index < args.length; index += 2) {
    const name = names.get(args[index]), value = args[index + 1];
    if (!name || !value || value.startsWith('--') || result[name] !== undefined) throw new Error('starter_browser_arguments_invalid');
    result[name] = value;
  }
  if (!result.manifest || !/^[a-f0-9]{40}$/u.test(result.commit ?? '')) throw new Error('starter_browser_arguments_invalid');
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
  if (privateValues.some(value => value && output.includes(value))
    || /(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|postgres(?:ql)?:\/\/|(?:token|quoteAcceptance|cookie|authorization)["']?\s*[:=]\s*["']?\S{16}|(?<![A-Za-z0-9_-])(?:rcv_)?[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-]))/iu.test(output)) {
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

export function browserArguments(app, reference, name, localImage, proofRun) {
  const fixtures = `type=bind,src=${join(app, '.context/care-browser')},dst=/app/.context/care-browser`;
  // The catalogue proof stages the installed receipt for the host to verify.
  const builds = `type=bind,src=${join(app, '.context/catalogue-builds')},dst=/app/.context/catalogue-builds`;
  // The application mount is read-only; the storefront proof writes its verdicts through this one.
  const verdicts = `type=bind,src=${join(app, storefrontVerdictDirectory)},dst=/app/${storefrontVerdictDirectory}`;
  // The JSON report lands in the writable fixture mount so a failed group can name its failed tests.
  const report = ['-e', `PLAYWRIGHT_JSON_OUTPUT_FILE=/app/.context/care-browser/${browserReportName}`,
    ...(proofRun ? ['-e', `OPENLUP_STOREFRONT_PROOF_RUN=${proofRun}`] : [])];
  return [...browserContainerArguments(app, reference, name, localImage, ['--mount', fixtures, '--mount', builds, '--mount', verdicts, ...report]),
    'node', 'node_modules/@playwright/test/cli.js', 'test', '--config', 'playwright.database.config.ts',
    '--workers=1', '--retries=0', '--reporter=dot,json', '--output=/tmp/test-results'];
}

const postgresSetupOperations = new Set([
  'acquire_image', 'start_container', 'readiness', 'bootstrap_connect', 'create_roles',
  'create_database', 'mark_demo_database', 'apply_migrations', 'installer_connect',
  'provision_publication_password', 'seed_database', 'create_catalogue_template', 'runtime_connect', 'verify_runtime_role',
]);
const systemErrorCodes = new Set([...getSystemErrorMap().values()].map(([code]) => code).filter(code => code.startsWith('E')));

function postgresSetupCode(code) {
  if (systemErrorCodes.has(code)) return `node_${code}`;
  if (typeof code === 'string' && code.length === 5 && /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/u.test(code)) return `sqlstate_${code}`;
  return 'unknown';
}

class PostgresSetupError extends Error {
  constructor(operation, error) {
    super('starter_browser_postgres_setup_failed');
    this.operation = postgresSetupOperations.has(operation) ? operation : 'unknown';
    this.code = postgresSetupCode(error?.code ?? error?.cause?.code);
  }
}

async function postgresSetupStep(operation, work) {
  try { return await work(); }
  catch (error) {
    if (error instanceof PostgresSetupError) throw error;
    throw new PostgresSetupError(operation, error);
  }
}

export async function acquireStarterPostgres(defer, io = { start: runPostgresContainer, ready: waitForPostgresTcpReady }) {
  const password = randomBytes(32).toString('hex');
  // The helper resolves its default test-postgres inventory pin through the shared pull loop.
  const container = await postgresSetupStep('start_container', () =>
    io.start({ name: `starter-browser-postgres-${randomBytes(6).toString('hex')}`, password }, postgresSetupStep));
  defer(() => container.remove());
  await postgresSetupStep('readiness', async () => {
    let lastProbeError;
    if (!await io.ready(container.connectionString, { onProbeFailure: error => { lastProbeError = error; } })) {
      throw new Error('starter_browser_postgres_not_ready', { cause: lastProbeError });
    }
  });
  return { ...container, password };
}

export async function provisionStarterPostgresRoles(bootstrap, installRole, runtimeRole, restoreRole, password) {
  await postgresSetupStep('bootstrap_connect', () => bootstrap.connect());
  await postgresSetupStep('create_roles', async () => {
    for (const [role, privileges] of [[installRole, 'INHERIT SUPERUSER'], [runtimeRole, 'NOINHERIT NOSUPERUSER'], [restoreRole, 'NOINHERIT NOSUPERUSER']]) {
      await bootstrap.query(`CREATE ROLE ${role} LOGIN ${privileges} NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    }
  });
}

export async function provisionStarterCatalogueTemplate(bootstrap, groupIndex, database, installRole) {
  if (browserGroupNeedsCatalogueTemplate(groupIndex))
    await postgresSetupStep('create_catalogue_template', () =>
      bootstrap.query(`CREATE DATABASE catalogue_browser_template TEMPLATE ${database} OWNER ${installRole}`));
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
 * The storefront proof group's Playwright command: four scenarios with control runs need about 210-260 s of quiet
 * windows alone. It stays under the 12-minute job and leaves room for install and cleanup.
 */
export const storefrontProofCommandTimeoutMs = 540_000;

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

/** The job budget against which a group's first attempt is measured before a rerun. */
export function starterBrowserRetryBudgetMs(env = processEnvironment) {
  const value = Number(env.OPENLUP_STARTER_BROWSER_RETRY_BUDGET_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : defaultRetryBudgetMs;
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

export async function runCatalogueUpgrade({ groups, manifest, commit, localImage }, reference, prove) {
  if (groups && !groups.includes(catalogueUpgradeGroupIndex)) return;
  await prove(manifest, commit, { reference, localImage, containerArguments: browserContainerArguments });
}

export function starterBrowserFailure(error, phase) {
  // Never publish assertion bodies, SQL details, connection strings or child errors.
  if (error instanceof PostgresSetupError) {
    return new Error(`starter_browser_${phase}_${error.operation}_failed_${error.code}`);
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

export async function runStarterBrowser(options) {
  const started = performance.now(), outputs = [], privateValues = [];
  let phase = 'inputs', image;
  const cancellation = new AbortController();
  const interrupt = () => cancellation.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const command = async (file, args, cwd = root, env = processEnvironment, timeout = browserCommandTimeoutMs) => {
    try {
      const result = await execute(file, args, { cwd, env, timeout, maxBuffer: 32 * 1024 * 1024, signal: cancellation.signal });
      outputs.push(result.stdout, result.stderr);
      return result.stdout;
    } catch (error) {
      outputs.push(error.stdout ?? '', error.stderr ?? '');
      if (phase === 'journeys') {
        const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
        const locations = [...new Set(output.match(/\[(?:supplements|coffee)\] › (?:browser\/)?(?:journey|acquisition|catalogue-products)\.spec\.ts:\d+:\d+/gu) ?? [])];
        const codes = [...new Set(output.match(/\b(?:starter|acquisition)_[a-z_]+\b/gu) ?? [])];
        const counts = output.match(/\b\d+ (?:passed|skipped|failed|did not run)\b/gu) ?? [];
        console.error(`Starter browser failures: ${locations.join('; ') || 'see selected specs'}; codes: ${codes.join(', ') || 'none'}; counts: ${counts.join(', ') || 'incomplete'}`);
      }
      throw new Error(`starter_browser_${phase}_failed`);
    }
  };
  try {
    await withConnectionCleanup(async (defer, guard, recordLoss) => {
      const { readCurrentPackManifest, assertInstalledPackages } = await import('./packages/pack-manifest-input.ts');
      const commit = (await command('git', ['rev-parse', 'HEAD'])).trim();
      if (options.commit !== commit) throw new Error('starter_browser_candidate_mismatch');
      const packs = readCurrentPackManifest(root, options.manifest, options.commit);
      phase = 'image';
      image = await resolveBrowserImage(undefined, options.localImage);
      console.log(`Starter browser image: ${image}`);
      console.log(`Starter browser image resolution: ${Math.round(performance.now() - started)} ms`);
      phase = 'application';
      await mkdir(join(root, '.context/scratch'), { recursive: true });
      const scratch = await mkdtemp(join(root, '.context/scratch/starter-browser-'));
      defer(() => rm(scratch, { recursive: true, force: true }));
      const app = join(scratch, 'app');
      defer(async () => {
        // Scan credentials from failed journeys too, before deleting the private fixture.
        for (const state of [app, ...browserJourneyGroups.flatMap((_, index) => [String(index), `${index}-retry`].flatMap(directory =>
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
      await command(process.execPath, ['examples/neutral-store/extract.mjs', app], root, env);
      for (const name of ['core', 'outbox', 'platform']) {
        const artifact = packs.get(`@openlup/${name}`);
        if (!artifact) throw new Error('starter_browser_package_missing');
        await copyFile(artifact.path, join(app, 'artifacts', `openlup-${name}.tgz`));
      }
      await command('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--prefer-offline', '--no-audit', '--fund=false'], app, env);
      assertInstalledPackages(app, ['@openlup/core', '@openlup/outbox', '@openlup/platform']);
      await command('npm', ['run', 'build'], app, env);
      const installed = createRequire(join(app, 'package.json'));
      const migrations = await import(pathToFileURL(installed.resolve('@openlup/platform/migrations')).href);
      const { applyDemoSeed, demonstrationMarker, provisionDemonstrationPublicationPassword } = await import(pathToFileURL(join(app, 'installation/install.ts')).href);
      const { readStarterCatalogueRules } = await import(pathToFileURL(join(app, 'host/editor-catalogue.ts')).href);
      const catalogueRules = readStarterCatalogueRules();
      const { configurations, selectConfiguration } = await import(pathToFileURL(join(app, 'owned/store.config.ts')).href);
      const proofKit = pathToFileURL(join(app, 'browser/storefront-proof-kit.ts')).href;
      const proof = await readSelectedStorefrontProof(app, options.groups, async path => (await import(proofKit)).readStorefrontProof(path));
      await mkdir(join(app, '.context'), { mode: 0o700 });
      await runBrowserGroups((groupIndex, selection, attempt) =>
          withCleanup(async defer => {
            const suffix = randomBytes(6).toString('hex'), hosts = [];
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
              const bootstrap = await postgresSetupStep('bootstrap_connect', () =>
                guard(new pg.Client({ connectionString: postgres.connectionString, connectionTimeoutMillis: 5000 })));
              defer(() => bootstrap.end());
              const installRole = 'starter_install', runtimeRole = 'starter_runtime', restoreRole = 'starter_restore';
              const password = randomBytes(32).toString('hex');
              privateValues.push(password);
              await provisionStarterPostgresRoles(bootstrap, installRole, runtimeRole, restoreRole, password);
              timed(`install_${configuration}`);
              const database = 'neutral_store';
              await postgresSetupStep('create_database', () => bootstrap.query(`CREATE DATABASE ${database} OWNER ${installRole}`));
              await postgresSetupStep('mark_demo_database', () => bootstrap.query(`COMMENT ON DATABASE ${database} IS '${demonstrationMarker}'`));
              const installUrl = `postgresql://${installRole}:${password}@127.0.0.1:${postgres.port}/${database}`;
              const selection = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres', migrationLogin: installRole, runtimeLogin: runtimeRole, restoreLogin: restoreRole };
              const { first, repeat } = await withCleanup(async release => {
                const { first, repeat, status } = await postgresSetupStep('apply_migrations', async () => {
                  const migrationPool = guard(new pg.Pool({ connectionString: installUrl,
                    options: migrations.qualifiedPostgresStartupOptions(selection), connectionTimeoutMillis: 5000 }));
                  release(() => migrationPool.end());
                  const runner = migrations.createPlatformPostgresMigrationRunner({ connectionString: installUrl }, { installation: selection, poolFactory: () => migrationPool });
                  return { first: await runner.apply(), repeat: await runner.apply(), status: await runner.status() };
                });
                if (repeat.applied.length || status.pending.length) throw new Error('starter_browser_migration_replay_failed');
                return { first, repeat };
              });
              console.log(`Starter ${configuration} migrations: ${first.applied.length}; repeat: ${repeat.applied.length}; elapsed: ${Math.round(performance.now() - started)} ms`);
              const state = join(app, '.context/care-browser', stateDirectory, configuration);
              await mkdir(state, { recursive: true, mode: 0o700 });
              const publicationPasswordFile = join(state, 'publication-password');
              await withCleanup(async release => {
                const installer = await postgresSetupStep('installer_connect', async () => {
                  const client = guard(new pg.Client({ connectionString: installUrl, connectionTimeoutMillis: 5000 }));
                  await client.connect();
                  return client;
                });
                release(() => installer.end());
                privateValues.push(await postgresSetupStep('provision_publication_password', () =>
                  provisionDemonstrationPublicationPassword(installer, publicationPasswordFile)));
                const seed = { connection: installer, installRole, runtimeRole, catalogueRules };
                timed(`seed_${configuration}`);
                await postgresSetupStep('seed_database', async () => {
                  await applyDemoSeed(selectConfiguration(configuration), seed);
                  await applyDemoSeed(selectConfiguration(configuration), seed);
                });
              });
              await provisionStarterCatalogueTemplate(bootstrap, groupIndex, database, installRole);
              timed('runtime');
              const runtimeUrl = `postgresql://${runtimeRole}@127.0.0.1:${postgres.port}/${database}`;
              await withCleanup(async release => {
                const runtime = await postgresSetupStep('runtime_connect', async () => {
                  const client = guard(new pg.Client({ host: '127.0.0.1', port: postgres.port, database, user: runtimeRole, password, connectionTimeoutMillis: 5000 }));
                  await client.connect();
                  return client;
                });
                release(() => runtime.end());
                const { rows } = await postgresSetupStep('verify_runtime_role', () =>
                  runtime.query('SELECT session_user,current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user'));
                if (rows[0]?.session_user !== runtimeRole || rows[0]?.current_user !== runtimeRole || rows[0]?.rolsuper !== false || rows[0]?.rolbypassrls !== false) throw new Error('starter_browser_runtime_role_required');
              });
              const key = randomBytes(32).toString('base64url');
              privateValues.push(key);
              const keyFile = join(scratch, `${groupIndex}-${configuration}-key.json`);
              await writeFile(keyFile, JSON.stringify({ current: key }), { mode: 0o600 });
              const port = await freePort(), baseURL = `http://127.0.0.1:${port}`;
              timed(`host_${configuration}`);
              const child = spawn(process.execPath, ['--experimental-strip-types', join(app, 'host/server.ts'), '--configuration', configuration,
                '--port', String(port), '--listen', '127.0.0.1', '--database-url', runtimeUrl, '--quote-acceptance-key-file', keyFile,
                '--catalogue-publication-password-file', publicationPasswordFile],
              { cwd: state, env: { ...env, PGPASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] });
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
              const browserRuntime = new URL(runtimeUrl);
              browserRuntime.password = password;
              hosts.push({ id: configuration, baseURL, ownerUrl: installUrl, runtimeUrl: browserRuntime.href,
                state: `/app/.context/care-browser/${stateDirectory}/${configuration}` });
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
            await rm(report, { force: true });
            let output;
            timed('journeys');
            const proofSummary = async playwrightExit => {
              if (!proofRun) return 0;
              try {
                // The summary carries no subject: the kit replaces each run's e-mail, and the private-output scan still applies.
                const kit = await import(proofKit);
                const scenarios = (await import(pathToFileURL(installed.resolve('@openlup/platform/storefront/testing')).href)).storefrontScenarios;
                const { exitCode, text } = await kit.storefrontProofReport(app, proofRun, { proof, identity: await kit.storefrontBuildIdentity(app, proof), scenarios, playwrightExit });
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
          }), () => cancellation.signal.aborted ? 'cancelled' : phase, options.groups, { retryJourneys: isHostedCi(processEnvironment), budgetMs: starterBrowserRetryBudgetMs(),
            reserveMs: !options.groups || options.groups.includes(catalogueUpgradeGroupIndex) ? catalogueUpgradeReserveMs : groupCleanupReserveMs });
    });
    await runCatalogueUpgrade(options, image, async (manifest, commit, browser) => {
      cancellation.signal.throwIfAborted();
      phase = 'catalogue_upgrade';
      const { provePublishedCatalogueUpgrade } = await import('./packages/exact-set-qualification.mjs');
      provePublishedCatalogueUpgrade(manifest, commit, browser);
    });
  } catch (error) {
    throw starterBrowserFailure(error, phase);
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    console.log(`Starter browser total: ${Math.round(performance.now() - started)} ms (including cleanup)`);
    try { scanPrivateOutput(outputs.join('\n'), privateValues); }
    catch { throw new Error(`starter_browser_private_output_detected_during_${phase}`); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runStarterBrowser(parseArguments(process.argv.slice(2))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
