import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile, access, lstat, mkdtemp, readdir, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { basename, resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { env } from 'node:process';
import { stripVTControlCharacters } from 'node:util';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { jobsHeldCode, jobsHeldGuidance, parseTargetOriginUrl, readStarterDiagnostic, starterDiagnostic, storeGuidance, unusedSeamCodes } from './shared/refusals.ts';
import { seedPhysicalGuidance } from './shared/seed-physical.ts';
import { actionPath } from './shared/action-path.ts';
import { assertRuntimeIdentity, connectRuntime, mountedRuntimeLine, prepareRuntimeHandoff,
  runtimeAuthFailed, runtimeConnectionString, runtimeMounted, runtimeReadFailed, runtimeUrl } from './host/runtime-database.ts';
import { applicationHealthcheck } from './host/healthcheck.ts';
import { browserGroupConfigurations, browserGroupNeedsCatalogueTemplate, browserJourneyGroups, storefrontProofGroupIndex, storefrontProofFiles, storefrontProofPlaywrightArguments } from './browser-groups.mjs';
import { catalogueApplyFix, catalogueApplyRefusal, isSkuLocalPriceRefusal, localPortFix, operatorChallengeGuidance, repriceRecovery, reportUnreadable, starterGuidance, starterRefusals } from './lifecycle-refusals.mjs';
import { installationFailure, installationFinding, installationReport, refusal } from './installation/refusals.ts';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const root = basename(moduleDir) === '_managed' ? dirname(moduleDir) : moduleDir;
const managedPrefix = moduleDir === root ? '' : '_managed/';
const npmSilent = process.argv[2] === '--npm-silent';
const [command, ...args] = process.argv.slice(npmSilent ? 3 : 2);
const packageNames = ['core', 'outbox', 'platform'];
const installationHintLimit = 240;
const json = args.includes('--json');
const proofUsage = './lifecycle proof postgres [--checkout] [--scenario <id>] [--database-url <url>] [--static-root <directory>] [--target-url <url>]';
const markDisposableUsage = './lifecycle mark-disposable --database-url <url>';
const lifecycleHelp = [
  'Usage: ./lifecycle <command> [options]',
  'Setup & Lifecycle:\n  candidate <core.tgz> <outbox.tgz> <platform.tgz>  |  down\n  up [--brief <file> | --configuration <id>] [--operator <e-mail>] [--json]\n  operator <e-mail>  |  sign-in-code <e-mail>\n  scaffold client [--list --json]  |  scaffold skeleton <empty-directory>',
  'Configuration & Settings:\n  settings <list|show|explain|check|diff|preview> [args...]\n  catalogue apply [--configuration <id>] [--prepare-only | --copy | --reprice] [--json]\n  delivery [preview <mode> | apply <mode> <revision>] --configuration <id>\n  ownership  |  origin  |  refusals [--json]',
  `Readiness & Proof:\n  readiness [--configuration <id>] [--target <name>] [--checkout <selection.json>] [--json]\n  verify [--checkout <selection.json>] [--json]\n  proof [--checkout] [--scenario <id>] [--json]  |  proof fixture [--scenario <id> [--width <pixels>]] [--target-url <url>] [--json]\n  ${proofUsage} [--json]  |  ${markDisposableUsage}\n  preview --states --json  |  browser [Playwright selection flags]`,
  'Operations & Jobs:\n  jobs [status | hold | release <held-since>] [--database-url <url>] [--configuration <id>] [--reason transfer|restored] [--fence-webhooks] [--json]\n  order-evidence <order-uuid> --configuration <id>  |  activation-gaps --configuration <id> [--cursor <position>]  |  repair-activation <order-uuid> --configuration <id>\n  checkout-recovery --configuration <id> --database-url <runtime-url>  |  checkout-recovery --configuration <id> --preview\n  care|renewal|mail-status|mail-reconcile --configuration <id> --database-url <runtime-url>\n  renewal-result --configuration <id> --operation <renewal-id> --reference <provider-payment> --operator <name> --reason <text>',
  'Backup & Upgrade:\n  backup [--stop] [--database-url <url>] [--data-dir <dir>] [--configuration <id>] [--out <file>]\n  restore <file> [--from <store>] [--database-url <url>] [--data-dir <dir>] [--configuration <id>] [--runtime-role <role>] [--fence-webhooks]\n  upgrade --to <version> [--plan | --rehearse]  |  upgrade --survival',
].join('\n\n') + '\n';

function run(executable, argv, input, toStderr = false) {
  execFileSync(executable, argv, { cwd: root,
    stdio: [input === undefined ? 'inherit' : 'pipe', toStderr ? 2 : 'inherit', 'inherit'],
    ...(input === undefined ? {} : { input }) });
}

function delegate(executable, argv, childEnv = env) {
  const result = spawnSync(executable, argv, { cwd: root, env: childEnv, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

async function resolveOpenlupBinary() {
  for (const candidate of [resolve(root, 'node_modules/.bin/openlup'), ...(existsSync(resolve(root, 'extract.mjs')) ? [resolve(root, '../../node_modules/.bin/openlup')] : [])]) {
    try { await access(candidate); return candidate; } catch { /* Try next candidate. */ }
  }
  throw starterDiagnostic('starter_installed_verify_unavailable');
}

function assertOperatorEmail(email) {
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(email) || email.length > 254)
    throw starterDiagnostic('starter_operator_email_invalid');
}

async function bootstrapStoreOperator(compose, email, notRunning) {
  composeRun(compose, ['exec', '-T', '--user', 'node', 'application', 'node', 'lifecycle.mjs', 'operator', email], undefined, notRunning);
  const { operatorRosterSql } = await import('./installation/operator-roster.ts');
  const { stdout } = composeRun(compose, ['exec', '-T', 'database', 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-v', `email=${email}`,
    '-U', 'starter_install', '-d', 'neutral_store'], operatorRosterSql, notRunning);
  if (stdout.trim() !== '1') throw starterDiagnostic('starter_operator_exists');
}

function lifecycleOptions(argv, allowConfiguration = true) {
  let configuration;
  let jsonSeen = false;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--json') {
      if (jsonSeen) throw starterDiagnostic('starter_argument_duplicate');
      jsonSeen = true;
      continue;
    }
    if (!allowConfiguration || argv[index] !== '--configuration') throw starterDiagnostic('starter_argument_unknown');
    if (configuration !== undefined) throw starterDiagnostic('starter_argument_duplicate');
    const value = argv[++index];
    if (!value || value.startsWith('--')) throw starterDiagnostic('starter_argument_value_required');
    configuration = value;
  }
  return configuration;
}

/** Take a single-valued option out of `argv`. */
function takeOption(argv, flag) {
  const index = argv.indexOf(flag);
  if (index < 0) return { rest: argv };
  if (argv.indexOf(flag, index + 1) >= 0) throw starterDiagnostic('starter_argument_duplicate');
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw starterDiagnostic('starter_argument_value_required');
  return { value, rest: argv.toSpliced(index, 2) };
}

function ownedConfiguration(owner, selected) {
  const key = selected ?? owner.defaultConfigurationId;
  if (json && owner.configurations && !Object.hasOwn(owner.configurations, key))
    throw starterDiagnostic('starter_configuration_unknown');
  return owner.selectConfiguration(selected);
}

const argumentObserved = {
  starter_argument_unknown: 'The lifecycle command received an unsupported option.',
  starter_argument_duplicate: 'The lifecycle command received the same option more than once.',
  starter_argument_value_required: 'An option has no value.',
  starter_port_invalid: 'The lifecycle command received an invalid OPENLUP_STARTER_PORT.',
};
function physicalFinding(error) {
  const diagnostic = readStarterDiagnostic(error);
  if (diagnostic?.guidance && Object.hasOwn(seedPhysicalGuidance, diagnostic.code))
    return { code: diagnostic.code, ...seedPhysicalGuidance[diagnostic.code], subject: diagnostic.guidance.subject };
}
function physicalReport({ code, path, observed, cause, fix, recheck, subject }) {
  const safeSubject = subject.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => `\\u{${char.codePointAt(0).toString(16)}}`);
  return installationReport(refusal(code, path, observed, cause, fix, recheck)) + `Subject: ${safeSubject}\n`;
}
function guidedReport({ code, guidance }) {
  return `${code}\nPath: ${guidance.path}\nFix: ${guidance.fix}\n`;
}
function commandRefusal(error, stage, allowLegacy = false) {
  const known = installationFinding(error) ?? physicalFinding(error);
  if (typeof error?.causeText === 'string' && starterGuidance(error.code))
    return { code: error.code, path: error.path ?? stage, observed: error.observed, cause: error.causeText, fix: error.fix, recheck: error.recheck };
  if (known) return known;
  const diagnostic = readStarterDiagnostic(error);
  const code = diagnostic?.code ?? (!json && allowLegacy && error instanceof Error ? error.message : undefined);
  const guidance = code && starterGuidance(code);
  if (!guidance) return installationFinding(installationFailure(error, stage, 'launch'));
  const prerequisite = stage === '/installation' ? 'demonstration installation'
    : stage === '/activation' ? 'sandbox activation' : stage === '/operator' ? 'operator command' : 'selected configuration';
  const { cause = `The ${prerequisite} failed a starter prerequisite.`, fix, recheck } = guidance;
  const observed = Object.hasOwn(argumentObserved, code) ? argumentObserved[code] : `The starter refused the ${prerequisite}.`;
  if (command === 'up' && stage === '/arguments' && code === 'starter_port_invalid')
    return installationFinding(refusal(code, stage, observed, 'The local starter requires a supported listener port.',
      `${localPortFix} Run \`./lifecycle up\` again.`));
  const [commandFix, commandRecheck] = command === 'refusals'
    ? ['Use `./lifecycle refusals` with at most one `--json` option.', 'Repeat the refusals command with the corrected options.']
    : command === 'jobs' && code.startsWith('starter_argument_') ? ['Use `./lifecycle jobs` to read, or `./lifecycle jobs release <held-since>` with the time that it shows.', 'Run `./lifecycle jobs`.']
    : command === 'operator' && code.startsWith('starter_argument_') ? ['Pass one e-mail address: `./lifecycle operator <e-mail>`.', 'Repeat `./lifecycle operator <e-mail>`.']
    : command === 'sign-in-code' && code.startsWith('starter_argument_') ? ['Pass one e-mail address: `./lifecycle sign-in-code <e-mail>`.', 'Repeat `./lifecycle sign-in-code <e-mail>`.']
    : command === 'readiness' && code.startsWith('starter_argument_') ? ['Use `./lifecycle readiness [--configuration <id>] [--target <name>] [--checkout <selection.json>] [--json]`.', 'Repeat `./lifecycle readiness --json`.']
    : command === 'settings' && code.startsWith('starter_argument_') ? ['Use `./lifecycle settings <list|show|explain|check|diff|preview> [args...]`.', 'Repeat `./lifecycle settings list --json`.']
    : command === 'origin' ? ['Run `./lifecycle origin` without arguments.', 'Run `./lifecycle origin`.'] : [];
  return installationFinding(refusal(code, diagnostic?.guidance?.path ?? stage, observed, cause,
    commandFix ?? diagnostic?.guidance?.fix ?? fix, commandRecheck ?? recheck));
}

function installReport(configuration, packs, finding) {
  return { formatVersion: 1, state: finding ? 'violated' : 'satisfied', exitCode: finding ? 2 : 0,
    configuration, packs, findings: finding ? [finding] : [] };
}

function emit(report, mark = '') {
  process.exitCode = report.exitCode;
  return new Promise((done, fail) => process.stdout.write(mark + JSON.stringify(report) + '\n', error => error ? fail(error) : done()));
}

const fields = (row, keys) => row && typeof row === 'object' && !Array.isArray(row)
  && Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
// Compose can print its own text on the installer's stdout, even without a line break.
// Only `up` asks for the mark, so a direct `install --json` stays plain JSON.
const reportMark = 'openlup-install-report:', markedReport = 'OPENLUP_STARTER_MARKED_REPORT';
async function readInstallReport(compose, argv, configuration) {
  const child = spawn('docker', [...compose.args, ...argv], { cwd: root, env: compose.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  child.stderr.on('data', bytes => { tail = (tail + bytes).slice(-8192); });
  const chunks = [];
  let failed = false;
  child.stdout.on('data', bytes => chunks.push(bytes));
  child.stdout.on('error', () => { failed = true; });
  child.on('error', () => { failed = true; });
  const [status, signal] = await new Promise(done => child.once('close', (...result) => done(result)));
  const launchFinding = composeFinding(tail, compose.env);
  if (launchFinding) throw starterDiagnostic(launchFinding);
  if (status !== 2) composeOutput(tail);
  const printed = Buffer.concat(chunks).toString();
  const [before, marked, ...repeated] = printed.split(reportMark);
  const end = marked?.indexOf('\n') ?? -1;
  const report = failed || signal || repeated.length || end < 0 ? undefined
    : await acceptInstallReport(marked.slice(0, end), status, configuration);
  if (report) {
    composeOutput(before + marked.slice(end + 1));
    return report;
  }
  composeOutput(printed, 8192);
  if (failed || signal || status !== 0) throw new Error('starter_installation_failed');
  throw refusal('starter_installation_report_unreadable', '/installation',
    'The installer finished without an error, but the starter could not read its report.',
    ...reportUnreadable);
}

async function acceptInstallReport(line, status, configuration) {
  let report;
  try { report = JSON.parse(line); } catch { return; }
  const catalogProductTypeRefSchema = Array.isArray(report?.packs) && report.packs.length
    ? (await import('@openlup/platform/catalog')).catalogProductTypeRefSchema : undefined;
  const version = catalogProductTypeRefSchema?.shape.version;
  if (!fields(report, ['formatVersion', 'state', 'exitCode', 'configuration', 'packs', 'findings'])
    || report.formatVersion !== 1 || report.exitCode !== status || report.configuration !== configuration
    || !Array.isArray(report.packs) || !Array.isArray(report.findings)) return;
  if (report.state === 'satisfied' && status === 0 && report.findings.length === 0 && report.packs.every(pack =>
    fields(pack, ['id', 'version', 'outcome', 'types', 'taxClasses']) && typeof pack.id === 'string'
    && version.safeParse(pack.version).success && ['installed', 'unchanged'].includes(pack.outcome)
    && Array.isArray(pack.types) && pack.types.every(type => catalogProductTypeRefSchema.safeParse(type).success)
    && Array.isArray(pack.taxClasses) && pack.taxClasses.every(key => typeof key === 'string'))) return report;
  const findingFields = ['code', 'path', 'observed', 'cause', 'fix', 'recheck'];
  const finding = report.findings[0];
  if (Object.hasOwn(seedPhysicalGuidance, finding?.code)) findingFields.push('subject');
  if (report.state === 'violated' && status === 2 && report.packs.length === 0 && report.findings.length === 1
    && fields(finding, findingFields) && findingFields.every(key => typeof finding[key] === 'string')
    && starterGuidance(finding.code)) return report;
}

function composeFinding(stderr, environment) {
  if (stderr.includes('starter_runtime_preflight_handoff_missing')
    || (environment.OPENLUP_STARTER_PREFLIGHT_HANDOFF && stderr.includes(environment.OPENLUP_STARTER_PREFLIGHT_HANDOFF) && /not found|no such file/u.test(stderr)))
    return 'starter_runtime_preflight_handoff_missing';
  if (/bind source path|error while mounting|invalid mount config|failed to mount/u.test(stderr)
    && environment.OPENLUP_STARTER_RUNTIME_SOURCE && stderr.includes(environment.OPENLUP_STARTER_RUNTIME_SOURCE))
    return 'starter_runtime_credential_mount_failed';
}

const projectFile = resolve(root, '.context/compose-project');
async function admitProjectState() {
  await mkdir(dirname(projectFile), { recursive: true, mode: 0o700 });
  const state = await lstat(dirname(projectFile));
  if (!state.isDirectory() || state.uid !== process.getuid() || (state.mode & 0o022))
    throw starterDiagnostic('starter_runtime_credential_source_invalid');
}
async function recordedProject() {
  try {
    const name = await readFile(projectFile, 'utf8');
    if (/^[a-z0-9][a-z0-9_-]*\n$/u.test(name)) return name.trim();
    throw starterDiagnostic('starter_runtime_project_record_invalid');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
async function lockProjectOperation() {
  const lock = resolve(dirname(projectFile), '.compose-operation');
  const pending = await mkdtemp(lock + '-');
  // Publish only a complete lock. The unique owner entry lets one retry reclaim it.
  const owner = process.pid + pending.slice(lock.length);
  await writeFile(resolve(pending, owner), '', { mode: 0o600 });
  async function release(name) {
    await unlink(resolve(lock, name));
    try { await rmdir(lock); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
  }
  try {
    while (true) {
      try { await rename(pending, lock); return () => release(owner); }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
      const [name] = await readdir(lock).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
      if (!name) continue;
      const pid = Number(/^([0-9]+)-[a-zA-Z0-9]+$/u.exec(name)?.[1]);
      if (!(pid > 0)) throw starterDiagnostic('starter_runtime_project_busy');
      try { process.kill(pid, 0); }
      catch (error) {
        if (error.code === 'ESRCH') {
          await release(name).catch(error => { if (error.code !== 'ENOENT') throw error; });
          continue;
        }
        if (error.code !== 'EPERM') throw error;
      }
      throw starterDiagnostic('starter_runtime_project_busy');
    }
  } finally { await rm(pending, { recursive: true, force: true }); }
}
async function recordProject(project) {
  const recorded = await recordedProject();
  if (recorded === project) return;
  if (recorded) throw starterDiagnostic('starter_runtime_project_mismatch');
  const pending = await mkdtemp(resolve(dirname(projectFile), '.compose-project-'));
  try {
    const file = resolve(pending, 'name');
    await writeFile(file, project + '\n', { mode: 0o600 });
    await rename(file, projectFile);
  } finally { await rm(pending, { recursive: true, force: true }); }
}

function composeOutput(output, limit = Infinity) {
  const safe = stripVTControlCharacters(output)
    .replace(/[^\S\n\t ]/gu, ' ')
    .replace(/SCRAM-SHA-256\$[^\s"']+|[a-f0-9]{64}/giu, '[redacted]');
  // Cut last, so that a shortened secret cannot escape the redaction.
  if (safe) process.stderr.write(safe.slice(-limit));
}

const dockerPrerequisites = [
  [['version', '--format', '{{.Server.Version}}'], 'Docker daemon',
    'Check the Docker daemon and active context with `docker version`.'],
  [['compose', 'version'], 'Docker Compose',
    'Run `docker compose version` in the same shell. Install the Compose plugin or restore the Docker CLI plugin path for this HOME.'],
];
const buildPrerequisite = [['buildx', 'version'], 'Docker Buildx',
  'Run `docker buildx version` in the same shell. Install the Buildx plugin or restore the Docker CLI plugin path for this HOME.'];
function checkDocker(commands) {
  for (const [args, dependency, fix] of commands) {
    const result = spawnSync('docker', args, { cwd: root, stdio: 'ignore' });
    if (result.status !== 0)
      throw refusal('starter_installation_failed', '/installation', dependency + ' is unavailable.',
        'The local image build needs a working Docker installation.', fix, 'Run `./lifecycle up --json` again.');
  }
}

function composeRun(compose, argv, input, finding) {
  const result = spawnSync('docker', [...compose.args, ...argv],
    { cwd: root, env: compose.env, input, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.status === 0) return result;
  const known = composeFinding(result.stderr ?? '', compose.env) ?? finding?.(result);
  if (!known) composeOutput((result.stdout ?? '') + (result.stderr ?? '') + (result.error?.code ?? ''));
  throw starterDiagnostic(known ?? 'starter_installation_failed');
}

/** Resolve what Compose would use, without changing anything. */
function composeConfig(compose, files = []) {
  const { stdout } = composeRun({ ...compose, env: { ...compose.env, OPENLUP_STARTER_PREFLIGHT_HANDOFF: '/dev/null' } },
    [...files, 'config', '--no-env-resolution', '--format', 'json']);
  return JSON.parse(stdout);
}
/** A path that this user may not read still exists. */
function fileState(path) {
  try { return statSync(path); }
  catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code) ? undefined : {}; }
}
/** Refuse a project that runs the store of another directory. A directory that was moved or deleted holds no store any more. */
function assertProjectFolder(project, recorded) {
  // `down` leaves the containers of `docker compose run` behind, so they do not say which directory runs the store.
  const { status, stdout, stderr, error } = spawnSync('docker', ['ps', '--all', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.oneoff=False', '--format', '{{.Label "com.docker.compose.project.working_dir"}}'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (status !== 0) {
    composeOutput((stderr ?? '') + (error?.code ?? ''));
    throw starterDiagnostic('starter_installation_failed');
  }
  // Docker lists the newest container first.
  const folder = stdout.split('\n').find(Boolean);
  if (!folder || !fileState(resolve(folder, 'compose.yaml'))) return;
  const [other, own] = [folder, root].map(path => fileState(path) ?? {});
  if (own.ino && other.dev === own.dev && other.ino === own.ino) return;
  const shown = folder.replace(/\p{C}/gu, '?');
  const observed = `The containers of the Compose project \`${project}\` were started from ${shown}.`;
  // The advised command acts on this project only, also when another store now uses the old directory of a moved one.
  throw refusal('starter_runtime_project_other_store', '/installation', `${observed} Nothing was changed.`,
    'One Compose project holds the containers and the data of one store directory.',
    `${observed} If you did not expect that, check COMPOSE_PROJECT_NAME: a value exported in the shell wins over \`.env\`. If this directory is a copy for a new store, give it a new name in \`.env\``
      + (recorded ? ' and remove `.context/compose-project` here.' : '.')
      + ` If this directory should continue that store, stop its containers with \`docker compose --project-name ${project} down\`. That keeps the data.`,
    'Repeat the command.');
}
/** The volume or directory that holds the database in one resolved configuration. */
function databaseStorage({ services, volumes }) {
  const mount = services?.database?.volumes?.find(({ target }) => target === '/var/lib/postgresql/data');
  return mount?.type === 'volume' ? volumes?.[mount.source]?.name ?? mount.source : mount?.source;
}

/** The application starts from compose.yaml alone, so an override must not move the database. */
function assertDatabaseStorage(compose, resolved) {
  const [used, own] = [resolved, composeConfig(compose, ['-f', 'compose.yaml'])].map(databaseStorage);
  if (used !== own) throw refusal('starter_compose_storage_unsupported', '/installation',
    `The installer would use the database in ${used ?? 'the container'}, and the application the one in ${own ?? 'the container'}.`,
    'A Compose override or COMPOSE_FILE gives the database another data volume. The application starts from compose.yaml only.',
    `Delete neither. Find out where your orders are with "Keep local stores separate" in the starter guide. If they are in ${used ?? 'the container'}, name it in compose.yaml as the guide shows, and remove the entry from the override. If they are in ${own ?? 'the container'}, remove the entry from the override.`);
}

const databaseLockHeld = 'starter_runtime_database_lock_held';
function volumeExists(name) {
  const { status, stderr, error } = spawnSync('docker', ['volume', 'inspect', name], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  if (status === 0) return true;
  if (!error && /no such volume/iu.test(stderr)) return false;
  throw error ?? new Error('starter_installation_failed');
}

function serviceFinding(compose, service, since, codes) {
  const { stdout } = spawnSync('docker', [...compose.args, 'logs', '--no-color', '--since', since, '--tail', '25', service],
    { cwd: root, env: compose.env, maxBuffer: 32_768, encoding: 'utf8' });
  return stdout?.match(new RegExp('^[^|]*\\| +(' + codes.join('|') + ')$', 'mu'))?.[1];
}

async function freshRuntimeRead(connectionString, prepare) {
  if (!connectionString) throw starterDiagnostic('starter_runtime_connection_required');
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  try {
    await connectRuntime(client);
    if (runtimeMounted()) await assertRuntimeIdentity(client);
    return await prepare?.(client);
  } finally { await client.end(); }
}
function runtimeFinding(error) {
  const code = readStarterDiagnostic(error)?.code ?? (error?.code === '28P01' ? runtimeAuthFailed : undefined);
  return code === runtimeReadFailed || code === runtimeAuthFailed ? code : undefined;
}

if (command === 'refusals') {
  try {
    lifecycleOptions(args, false);
    process.stdout.write(json ? JSON.stringify(starterRefusals) + '\n' : Object.entries(starterRefusals)
      .map(([code, { cause, fix, recheck }]) => [code, cause ?? '', fix, recheck].join('\t')).join('\n') + '\n');
  } catch (error) {
    const { code, fix } = commandRefusal(error, '/arguments', true);
    process.stderr.write(`${code}\nFix: ${fix}\n`);
    process.exitCode = 2;
  }
} else if (command === 'candidate') {
  if (args.length !== 3) throw new Error('starter_candidate_requires_three_tarballs');
  const artifacts = [];
  for (let index = 0; index < packageNames.length; index++) {
    const path = resolve(args[index]);
    const archive = await readFile(path);
    // Read one known member without extracting arbitrary paths or executing package hooks.
    const manifest = JSON.parse(execFileSync('tar', ['-xOf', path, 'package/package.json'], {
      encoding: 'utf8', maxBuffer: 1024 * 1024,
    }));
    const name = packageNames[index];
    if (manifest.name !== `@openlup/${name}` || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version)) {
      throw new Error('starter_candidate_identity_mismatch');
    }
    artifacts.push({ name: manifest.name, version: manifest.version,
      sha256: createHash('sha256').update(archive).digest('hex'), source: path, target: `artifacts/openlup-${name}.tgz` });
  }
  if (new Set(artifacts.map(artifact => artifact.version)).size !== 1) throw new Error('starter_candidate_set_mismatch');
  await mkdir(resolve(root, 'artifacts'), { recursive: true });
  for (const artifact of artifacts) await copyFile(artifact.source, resolve(root, artifact.target));
  await writeFile(resolve(root, 'artifacts/identity.json'), JSON.stringify({
    schemaVersion: 1, kind: 'local-candidate', artifacts: artifacts.map(({ source, ...artifact }) => artifact),
  }, null, 2) + '\n');
  run('npm', ['install', '--package-lock-only', '--ignore-scripts']);
  process.stdout.write('next: npm ci\n');
} else if (command === 'catalogue') {
  const report = await catalogueApply(args);
  if (json) await emit(report);
  else {
    process.exitCode = report.exitCode;
    if (report.receipts.length) await new Promise((done, fail) => {
      const observations = report.receipts.map(receipt => JSON.stringify(receipt) + '\n').join('');
      process.stdout.write(observations, error => error ? fail(error) : done());
    });
    for (const finding of report.findings) {
      const subject = finding.subject === undefined ? '' : `Subject: ${safePrompt(String(finding.subject))}\n`;
      process.stderr.write(`${finding.code}\n${subject}Observed: ${safePrompt(finding.observed)}\nCause: ${finding.cause}\nFix: ${finding.fix}\nRecheck: ${finding.recheck}\n`);
    }
  }
} else if (command === 'up') {
  let configuration = '', packs = [], stage = '/arguments';
  let final, handoff, unlock, dataVolume, briefStep;
  try {
    const { value: briefPath, rest: afterBrief } = takeOption(args, '--brief');
    const { value: operatorEmail, rest } = takeOption(afterBrief, '--operator');
    if (operatorEmail) assertOperatorEmail(operatorEmail);
    const selected = lifecycleOptions(rest);
    let prepared;
    if (briefPath) {
      stage = '/brief';
      briefStep = await import('./installation/brief.ts');
      if (selected !== undefined) throw briefStep.briefRefusal('starter_brief_configuration_conflict', '--configuration', 'The command received both `--brief` and `--configuration`.');
      prepared = await briefStep.prepareBrief(root, briefPath);
    }
    const { assertConfig, assertConfigurationId, parseStarterPort } = await import('./shared/config.ts');
    stage = '/configuration';
    const config = prepared?.config ?? ownedConfiguration(await import('./owned/store.config.ts'), selected);
    if (json) assertConfigurationId(config.id);
    configuration = config.id;
    assertConfig(config);
    stage = '/arguments';
    if (await stat(resolve(root, 'owned/storefront-proof.json')).then(() => true, () => false)) {
      const { readClientUnit } = await import('./client-unit.mjs');
      readClientUnit(root);
    }
    const port = parseStarterPort(env.OPENLUP_STARTER_PORT || undefined, config.publicOrigin === undefined);
    // Give each Compose subprocess the same listener port, ahead of any .env value.
    env.OPENLUP_STARTER_PORT = String(port);
    stage = '/installation';
    const start = Date.now();
    const progress = step => process.stderr.write(`[up +${Date.now() - start}ms] ${step}\n`);
    progress('preflight');
    checkDocker(dockerPrerequisites);
    const compose = { args: ['compose'], env: { ...env, OPENLUP_STARTER_PREFLIGHT_HANDOFF: '/dev/null' } };
    const resolved = composeConfig(compose);
    const { name: project, volumes } = resolved;
    await admitProjectState();
    unlock = await lockProjectOperation();
    if (!/^[a-z0-9][a-z0-9_-]*$/u.test(project)) throw starterDiagnostic('starter_runtime_project_record_invalid');
    const recorded = await recordedProject();
    if (recorded && recorded !== project) throw starterDiagnostic('starter_runtime_project_mismatch');
    assertProjectFolder(project, recorded);
    compose.args.push('--project-name', project);
    assertDatabaseStorage(compose, resolved);
    dataVolume = volumes?.database?.name ?? project + '_database';
    if (prepared) progress(await prepared.apply(volumeExists(dataVolume) ? dataVolume : undefined) ? 'wrote the store from the brief' : 'the brief is unchanged');
    if (prepared?.unconnected) progress(`not connected by this command: ${prepared.unconnected}`);
    await recordProject(project);
    handoff = prepareRuntimeHandoff(project, [root]);
    Object.assign(compose.env, handoff.environment);
    progress('build images');
    let build;
    try { build = composeRun(compose, ['build']); }
    catch (error) {
      // Some Compose versions build without Buildx, so its absence only explains a failed build.
      checkDocker([buildPrerequisite]);
      throw error;
    }
    composeOutput(build.stdout + build.stderr);
    progress('database');
    const databaseSince = new Date().toISOString();
    const database = composeRun(compose, ['up', '--wait', 'database'], undefined,
      () => serviceFinding(compose, 'database', databaseSince, [databaseLockHeld]));
    composeOutput(database.stdout + database.stderr);
    progress('install migrations and catalogue');
    const report = await readInstallReport(compose, ['run', '--rm', '--no-deps', '-T', '--env', markedReport + '=1', 'installation',
      'node', 'lifecycle.mjs', 'install', '--configuration', configuration, '--json'], configuration);
    if (report.state === 'violated') final = report;
    else {
      packs = report.packs;
      progress('application');
      // Install and runtime receive the same non-secret configuration through arguments.
      const override = { services: { application: { command: [
        'node', '--experimental-strip-types', 'lifecycle.mjs', 'serve-demo',
        '--configuration', config.id, '--port', String(port), '--listen', '0.0.0.0',
        '--database-url', 'postgresql://starter_runtime@database:5432/neutral_store',
        '--catalogue-publication-password-file', '/application/.context/catalogue-builds/.publication-password',
      ] } } };
      const healthcheck = applicationHealthcheck(config.publicOrigin, port);
      if (healthcheck) override.services.application.healthcheck = healthcheck;
      const appSince = new Date().toISOString();
      composeRun(compose, ['-f', 'compose.yaml', '-f', '-', 'up', '--wait', 'application'], JSON.stringify(override),
        () => serviceFinding(compose, 'application', appSince,
          [runtimeReadFailed, runtimeAuthFailed, 'starter_trusted_proxy_invalid', 'starter_trusted_proxy_conflict',
            'OPENLUP_E_STARTER_REQUESTER_KEY_INVALID',
            ...Object.keys(storeGuidance), ...Object.values(unusedSeamCodes)]));
      progress('runtime probe');
      composeRun(compose, ['exec', '-T', 'application', 'node', 'lifecycle.mjs', 'runtime-probe'], undefined,
        ({ stdout }) => [runtimeReadFailed, runtimeAuthFailed].includes(stdout?.trim()) ? stdout.trim() : undefined);
      if (operatorEmail) {
        stage = '/operator';
        progress('operator');
        await bootstrapStoreOperator(compose, operatorEmail);
      }
      const originUrl = config.publicOrigin ?? `http://127.0.0.1:${port}`;
      progress(`ready: ${originUrl}`);
      if (!json) {
        if (operatorEmail) {
          const { routes } = await import('./shared/routes.ts');
          process.stderr.write(`Operator ${operatorEmail} is ready: open ${originUrl}${routes.admin[config.market.defaultLocale]} and read the code with \`./lifecycle sign-in-code ${operatorEmail}\`.\n`);
        } else {
          process.stderr.write('Operator panel: run `./lifecycle operator <your e-mail>` once to create the operator.\n');
        }
      }
      final = installReport(configuration, packs);
      if (!json) {
        const say = text => process.stdout.write(text + '\n');
        const log = `Read the output of the host: docker compose --project-name ${project} logs application`;
        try {
          const { worker, unconfirmed, hold } = JSON.parse(composeRun(compose, ['exec', '-T', 'application', 'node', 'lifecycle.mjs',
            'background-status', '--configuration', configuration]).stdout);
          if (typeof worker !== 'boolean' || !Number.isInteger(unconfirmed)) throw new Error('invalid background status');
          if (hold) say(`${hold.observed} ${hold.fix}`);
          else say(worker ? `A background worker runs for the configuration ${configuration}.`
            : `No background worker is connected for the configuration ${configuration}. ${log}`);
          if (unconfirmed) say(`${unconfirmed} renewal payment${unconfirmed === 1 ? ' has' : 's have'} no final result. See Exceptions in the operator panel.`);
        } catch { say(`The background worker and the renewal payments could not be checked. ${log}`); }
        if (!config.renewal.enabled) {
          // The skeleton keeps the renewal settings inside owned/store.config.ts.
          const file = ['owned/renewal.config.ts', 'owned/store.config.ts'].find(name => existsSync(resolve(root, name)));
          say(`Renewals are off, so no subscription is charged again. To renew subscriptions, set 'enabled: true' in ${file} and run ./lifecycle up again.`);
        }
      }
    }
  } catch (error) {
    if (briefStep && error instanceof briefStep.StoreBriefRefusedError) {
      const { findings, omittedFindings } = briefStep.briefReport(error);
      if (json) final = { ...installReport('', []), state: 'violated', exitCode: 2, findings, omittedFindings };
      else {
        process.stderr.write(briefStep.briefText(findings, omittedFindings));
        process.exitCode = 2;
      }
    } else {
      const finding = commandRefusal(error, stage, stage !== '/installation');
      if (finding.code === databaseLockHeld && typeof dataVolume === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(dataVolume))
        finding.fix = finding.fix.replace('<volume>', dataVolume);
      if (json) final = installReport(configuration, packs, finding);
      else {
        if (Object.hasOwn(finding, 'subject')) process.stderr.write(physicalReport(finding));
        else if (finding.code.startsWith('starter_brief_') || stage === '/operator' || stage === '/installation' && /^starter_(runtime|compose)_/u.test(finding.code))
          process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
        else process.stderr.write(`${finding.code}\nFix: ${finding.fix}\n`);
        process.exitCode = 2;
      }
    }
  } finally { try { handoff?.cleanup(); } finally { await unlock?.(); } }
  if (json) await emit({ command: 'up', ...final });
  else if (final?.state === 'violated') {
    process.exitCode = 2;
    const finding = final.findings[0];
    process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
  }
} else if (command === 'runtime-probe') {
  try { await freshRuntimeRead(runtimeConnectionString()); }
  catch (error) { process.stdout.write((runtimeFinding(error) ?? 'starter_installation_failed') + '\n'); process.exitCode = 2; }
} else if (command === 'background-status') {
  // Internal container entry for `up` and `readiness`. A failed read says nothing here, because its error can hold private text.
  try {
    const { workerConnected } = await import('./host/background-work.ts');
    const noWait = args.includes('--no-wait');
    if (noWait && args.indexOf('--no-wait') !== args.lastIndexOf('--no-wait')) throw starterDiagnostic('starter_argument_duplicate');
    const configuration = lifecycleOptions(noWait ? args.filter(a => a !== '--no-wait') : args);
    const { countUnconfirmedRenewals } = await import('./host/support-exceptions.ts');
    const { readJobsHold } = await import('./host/job-admission.ts');
    const owner = await import('./owned/store.config.ts').catch(() => undefined);
    const runningConfig = await readFile(resolve(root, '.context/running-configuration'), 'utf8')
      .then(t => t.trim(), () => undefined);
    const validRunning = runningConfig && owner?.configurations && Object.hasOwn(owner.configurations, runningConfig)
      ? runningConfig : undefined;
    if (configuration !== undefined && validRunning && configuration !== validRunning) {
      process.stdout.write(JSON.stringify({ worker: false, unconfirmed: 0, configuration: validRunning }) + '\n');
    } else {
      const effectiveId = configuration ?? validRunning;
      const config = owner ? (effectiveId === undefined ? owner.selectConfiguration() : owner.configurations?.[effectiveId]) : undefined;
      const status = await freshRuntimeRead(runtimeConnectionString(), async db => {
        const hold = await readJobsHold(db), unconfirmed = await countUnconfirmedRenewals(db);
        let stockAvailability;
        const skus = config?.offer.products.map(p => p.sku) ?? [];
        if (config && skus.length) {
          try {
            const { createPostgresStockAvailability } = await import('@openlup/platform/inventory');
            const stock = await createPostgresStockAvailability(db, { sourceKey: `starter-demo:${config.id}`, now: () => new Date().toISOString() }).readInstalled(skus);
            stockAvailability = Object.fromEntries(skus.map(sku => [sku, stock.get(sku)?.stale ? 0 : stock.get(sku)?.availableForNewPurchases ?? 0]));
          } catch { /* Preserve worker/hold status if stock availability cannot be read. */ }
        }
        const base = hold ? { worker: false, unconfirmed, hold: jobsHeldGuidance(hold) }
          : { worker: await workerConnected(db, config?.id ?? configuration, noWait ? 0 : undefined), unconfirmed };
        return { ...base, ...(config ? { configuration: config.id } : {}), ...(stockAvailability ? { stockAvailability } : {}) };
      });
      process.stdout.write(JSON.stringify(status) + '\n');
    }
  } catch { process.exitCode = 2; }
} else if (command === 'serve-demo') {
  // Internal container entry: private runtime state never enters the image or Compose values.
  try {
    const { assertConfig, parseHostArguments } = await import('./shared/config.ts');
    const { selectConfiguration } = await import('./owned/store.config.ts');
    const options = parseHostArguments(args, false);
    const config = selectConfiguration(options.configuration);
    assertConfig(config);
    await mkdir(resolve(root, '.context'), { recursive: true, mode: 0o700 });
    await writeFile(resolve(root, '.context/running-configuration'), config.id + '\n', { mode: 0o600 });
    const { prepareDemonstrationQuoteKey } = await import('./installation/install.ts');
    const keyFile = await freshRuntimeRead(runtimeConnectionString(options.databaseUrl),
      connection => prepareDemonstrationQuoteKey(connection, resolve(root, '.context'), config));
    const proxy = env.OPENLUP_STARTER_TRUSTED_PROXY;
    const proxyArguments = proxy
      ? ['--trusted-proxy', (await import('./host/requester.ts')).containerTrustedProxy(proxy)] : [];
    process.argv = [process.execPath, resolve(moduleDir, 'host/server.ts'), ...args, ...proxyArguments,
      '--quote-acceptance-key-file', keyFile, '--worker'];
    await import('./host/server.ts');
  } catch (error) {
    const diagnostic = readStarterDiagnostic(error);
    const structuredCode = error instanceof Error ? /^OPENLUP_E_[A-Z0-9_]+(?=\nObserved: )/u.exec(error.message)?.[0] : undefined;
    const code = (runtimeMounted() ? runtimeFinding(error) : undefined) ?? diagnostic?.code ?? error?.code ?? structuredCode ??
      (error instanceof Error && starterGuidance(error.message) ? error.message : 'starter_demo_start_failed');
    const finding = physicalFinding(error);
    const fullRefusal = error instanceof Error && Boolean(starterGuidance(code)) && error.message.startsWith(`${code}\nObserved: `);
    if (!finding && diagnostic?.guidance?.fix) process.stderr.write(guidedReport(diagnostic));
    else process.stderr.write(finding ? physicalReport(finding) : fullRefusal ? `${error.message}\n` : `${code}\n`);
    process.exitCode = 2;
  }
} else if (command === 'install') {
  // One-shot installation entry; no install connection reaches the HTTP host.
  const installEntry = Symbol.for('openlup.neutral-store.install-entry');
  // This one-shot process has its own catalogue admission before the host import.
  Reflect.set(globalThis, installEntry, true);
  let configuration = '', stage = '/arguments';
  let final;
  try {
    let rest = args;
    const take = flag => { const taken = takeOption(rest, flag); rest = taken.rest; return taken.value; };
    const ext = {
      databaseUrl: take('--database-url'), roleMode: take('--role-mode'), target: take('--target'), runtimeLogin: take('--runtime-login'),
      restoreLogin: take('--restore-login'), operatorLogin: take('--operator-login'), bootstrapLogin: take('--bootstrap-login'),
      trustedControlPlane: take('--trusted-control-plane'), dataDir: take('--data-dir'),
    };
    const envInstallUrl = env.OPENLUP_INSTALL_DATABASE_URL?.trim() || (!runtimeMounted() ? env.DATABASE_URL?.trim() : undefined);
    const envInstallTarget = env.OPENLUP_INSTALL_TARGET?.trim() || undefined;
    const externalInstall = Object.values(ext).some(v => v !== undefined) || Boolean(envInstallUrl) || Boolean(envInstallTarget);
    const selected = lifecycleOptions(rest) ?? (externalInstall ? env.OPENLUP_CONFIGURATION?.trim() || undefined : undefined);
    stage = '/configuration';
    const [installation, owner] = await Promise.all([
      import('./installation/install.ts'), import('./owned/store.config.ts'),
    ]).catch(error => {
      const diagnostic = readStarterDiagnostic(error);
      if (json ? diagnostic : diagnostic?.guidance?.fix && !physicalFinding(error)) throw error;
      throw installationFailure(error);
    });
    const config = ownedConfiguration(owner, selected);
    if (json) {
      const { assertConfig, assertConfigurationId } = await import('./shared/config.ts');
      assertConfigurationId(config.id);
      configuration = config.id;
      assertConfig(config);
    }
    stage = '/installation';
    const progress = json ? process.stderr : process.stdout;
    let packs;
    if (externalInstall) {
      const rawTrusted = ext.trustedControlPlane !== undefined ? ext.trustedControlPlane : env.OPENLUP_TRUSTED_CONTROL_PLANE;
      const trustedRoles = rawTrusted !== undefined && (ext.trustedControlPlane !== undefined || rawTrusted !== '')
        ? rawTrusted.split(',').map(name => name.trim()) : undefined;
      if (trustedRoles && (!trustedRoles.length || trustedRoles.some(name => !name)))
        throw refusal('starter_external_install_roles_required', '--trusted-control-plane', 'Trusted control-plane roles must be a non-empty comma-separated list of role names.',
          'An empty or comma-only trusted control-plane value cannot declare provider roles.', 'Pass a comma-separated list of role names to --trusted-control-plane or omit it.', 'Repeat `./lifecycle install`.');
      const target = ext.target ?? envInstallTarget;
      const operatorLogin = ext.operatorLogin ?? (env.OPENLUP_OPERATOR_ROLE?.trim() || undefined), bootstrapLogin = ext.bootstrapLogin ?? (env.OPENLUP_BOOTSTRAP_ROLE?.trim() || undefined), dataDir = ext.dataDir ?? (env.OPENLUP_DATA_DIR?.trim() || undefined);
      packs = await installation.installExternalPostgres(config, {
        databaseUrl: ext.databaseUrl ?? envInstallUrl ?? '', roleMode: ext.roleMode ?? (env.OPENLUP_INSTALL_ROLE_MODE?.trim() || 'installer-managed'),
        ...(target ? { target } : {}),
        runtimeLogin: ext.runtimeLogin ?? env.OPENLUP_RUNTIME_ROLE?.trim() ?? '', restoreLogin: ext.restoreLogin ?? env.OPENLUP_RESTORE_ROLE?.trim() ?? '',
        ...(operatorLogin ? { operatorLogin } : {}), ...(bootstrapLogin ? { bootstrapLogin } : {}),
        ...(trustedRoles ? { trustedControlPlane: { roleNames: trustedRoles } } : {}), ...(dataDir ? { dataDir } : {}), progress,
      });
    } else packs = await installation.installDemonstration(config, installation.bootstrapDemonstration, progress);
    if (json) final = installReport(configuration, packs);
  } catch (error) {
    if (json) final = installReport(configuration, [], commandRefusal(error, stage, stage !== '/installation'));
    else {
      const finding = physicalFinding(error);
      let report = finding ? physicalReport(finding) : installationReport(error);
      if (!report) {
        const diagnostic = readStarterDiagnostic(error);
        const code = error instanceof Error ? error.message : 'starter_installation_failed';
        const hint = [error?.hint, error?.cause?.hint].find(value => typeof value === 'string' && value.trim());
        report = diagnostic?.guidance?.fix ? guidedReport(diagnostic) : `${code}\n${hint ? hint.trim().replace(/\s+/gu, ' ').slice(0, installationHintLimit) + '\n' : ''}`;
      }
      process.exitCode = 2;
      await new Promise((resolve, reject) => process.stderr.write(report, error => error ? reject(error) : resolve()));
    }
  } finally { Reflect.deleteProperty(globalThis, installEntry); }
  if (json) await emit(final, env[markedReport] === '1' ? reportMark : '');
  // The installed runner owns its pool; this one-shot process owns its lifetime.
  process.exit(process.exitCode ?? 0);
} else if (command === 'browser') {
  await databaseBrowserRecipe(args);
} else if (command === 'scaffold') {
  if (args[0] === 'skeleton') {
    const destination = args[1];
    if (!destination || args.length !== 2 || destination.startsWith('--')) {
      process.stderr.write('Usage: ./lifecycle scaffold skeleton <empty-directory>\n');
      process.exitCode = 1;
    } else {
      const target = resolve(root, destination);
      const entries = await readdir(target).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const sourceMode = await access(resolve(moduleDir, 'extract.mjs')).then(() => true, () => false);
      const { extractSkeleton, portRefusal } = entries.length || sourceMode ? {} :
        await (await import('./skeleton-extract.mjs')).prepareSkeleton(moduleDir);
      if (entries.length > 0) {
        process.stderr.write('starter_extract_directory_not_empty\n');
        process.exitCode = 1;
      } else if (sourceMode) {
        const res = spawnSync(process.execPath, [resolve(moduleDir, 'extract.mjs'), target, '--skeleton'], {
          cwd: moduleDir,
          stdio: 'inherit',
        });
        process.exitCode = res.status ?? 1;
      } else if (portRefusal) {
        process.stderr.write(portRefusal);
        process.exitCode = 2;
      } else {
        const { skeletonProvenance } = await import('./starter-upgrade.mjs');
        let provenance, application;
        try {
          application = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
          provenance = await skeletonProvenance(root, await starterOrigin(), application);
        } catch (error) {
          const observed = error?.observed ?? (error instanceof SyntaxError || error?.code
            ? 'Missing or invalid starter input.' : error.message);
          writeProofRefusal(refusal('starter_origin_invalid', '.starter-origin.json', observed,
            'Scaffolding needs a consistent full starter extraction.',
            'Use a clean released parent. Check access to its release inputs, finish any pending upgrade and run npm ci.',
            'Run ./lifecycle origin and repeat scaffold skeleton.'));
          process.exitCode = 2;
        }
        if (provenance) {
          await extractSkeleton({ source: moduleDir, target, provenance, application });
          process.stdout.write(`Created thin storefront skeleton: ${target}\n`);
        }
      }
    }
  } else {
    const { scaffoldClient, writeScaffoldGuidance } = await import('./scaffold-client.mjs');
    try { await scaffoldClient(root, args); }
    catch (error) {
      writeProofRefusal(error, writeScaffoldGuidance);
      process.exitCode = 2;
    }
  }
} else if (command === 'checkout-recovery' && args.includes('--preview')) {
  const { selectConfiguration } = await import('./owned/store.config.ts');
  const { assertConfig } = await import('./shared/config.ts');
  const { previewCheckoutReminders } = await import('./host/checkout-reminders.ts');
  args.splice(args.indexOf('--preview'), 1);
  const config = selectConfiguration(lifecycleOptions(args));
  assertConfig(config);
  process.stdout.write(JSON.stringify({ kind: 'owned_preview', configuration: config.id,
    reminders: previewCheckoutReminders(config.checkoutRecoveryReminders) }) + '\n');
} else if (command === 'preview') {
  if (args.length === 2 && args.includes('--states') && json) {
    const { fixtureStateList } = await import('./host/fixture-mode.ts');
    process.stdout.write(JSON.stringify(fixtureStateList()) + '\n');
  } else {
    writeProofRefusal(fixtureProofRefusal('starter_argument_unknown', 'Expected --states and --json.',
      'The preview command lists the fixture state catalogue as JSON.', 'Run `./lifecycle preview --states --json`.'));
    process.exitCode = 2;
  }
} else if (command === 'proof' && args[0] === 'fixture') {
  await storefrontProofFixture(args.slice(1));
} else if (command === 'proof' && args[0] === 'postgres') {
  await storefrontProofPostgres(args.slice(1));
} else if (command === 'proof') {
  if (!args.length || args[0].startsWith('--')) await storefrontProofPostgres(args);
  else {
    await writeProofError(refusal('starter_argument_unknown', 'argv', 'The proof command received an unsupported subcommand.',
      'Use fixture or postgres, or pass postgres proof options directly.', `Use ./lifecycle proof fixture [...] or ${proofUsage}.`, 'Run the corrected command again.'),
      'postgres_sandbox', json, 2);
  }
} else if (command === 'mark-disposable') {
  await markDisposable(args);
} else if (command === 'settings' && args.slice(0, [...args, '--'].indexOf('--')).includes('--help')) {
  delegate(await resolveOpenlupBinary(), ['settings', ...args]);
} else if (['mail-status', 'mail-reconcile', 'checkout-recovery', 'order-evidence', 'activation-gaps', 'repair-activation', 'care', 'renewal', 'renewal-result', 'settings'].includes(command)) {
  const evidence = command === 'order-evidence';
  const repair = command === 'repair-activation';
  const gaps = command === 'activation-gaps';
  const record = command === 'renewal-result';
  try {
    if (command === 'settings') {
      if (runtimeMounted()) {
        if (!['show', 'preview'].includes(args[0])) throw starterDiagnostic('starter_argument_unknown');
        const line = mountedRuntimeLine();
        if (args.slice(1).some(arg => /^--(?:app|database-url|database-password-fd)(?:=|$)/u.test(arg)))
          throw starterDiagnostic('starter_argument_unknown');
        const target = await settingsDatabaseUrl(args);
        const child = spawn(await resolveOpenlupBinary(),
          ['settings', ...args, '--app', `./${managedPrefix}owned/settings-host.ts`, '--database-url', target, '--database-password-fd', '3'],
          { cwd: root, stdio: ['inherit', 'inherit', 'inherit', 'pipe'] });
        child.stdio[3].on('error', () => {});
        child.stdio[3].end(line);
        process.exitCode = await new Promise((done, fail) => { child.once('error', fail); child.once('close', code => done(code ?? 1)); });
      } else {
        if (!['list', 'show', 'explain', 'check', 'diff', 'preview'].includes(args[0])) throw starterDiagnostic('starter_argument_unknown');
        if (args.slice(1).some(arg => /^--(?:app|database-password-fd)(?:=|$)/u.test(arg)))
          throw starterDiagnostic('starter_argument_unknown');
        delegate(await resolveOpenlupBinary(), ['settings', ...args, '--app', `./${managedPrefix}owned/settings-host.ts`]);
      }
    } else {
      const { selectConfiguration } = await import('./owned/store.config.ts');
      const { parseHostArguments, assertConfig } = await import('./shared/config.ts');
      let cursor;
      if (gaps && args.includes('--cursor')) {
        const index = args.indexOf('--cursor');
        cursor = args[index + 1];
        if (!cursor || cursor.startsWith('--') || index !== args.lastIndexOf('--cursor'))
          throw starterDiagnostic('starter_activation_repair_refused');
        args.splice(index, 2);
      }
      const orderRef = repair || evidence ? args.shift() : undefined;
      if (evidence && !(await import('./host/recurring-fence.ts')).isUuid(orderRef))
        throw starterDiagnostic('starter_order_evidence_unavailable');
      if (repair && !(await import('./host/recurring-fence.ts')).isUuid(orderRef))
        throw starterDiagnostic('starter_activation_repair_refused');
      let payment;
      if (record) {
        const take = name => {
          const index = args.indexOf(name), value = args[index + 1]?.trim();
          if (index < 0 || !value || value.startsWith('--') || index !== args.lastIndexOf(name))
            throw starterDiagnostic('starter_renewal_result_arguments_invalid');
          args.splice(index, 2);
          return value;
        };
        // The operator panel shows the case reference, so the command also accepts that form.
        payment = { operationId: take('--operation').replace(/^renewal_unconfirmed:/u, ''),
          providerPaymentRef: take('--reference'), operator: take('--operator'), reason: take('--reason') };
        if (!(await import('./host/recurring-fence.ts')).isUuid(payment.operationId))
          throw starterDiagnostic('starter_renewal_result_arguments_invalid');
      }
      const diagnostics = command === 'renewal' && args.includes('--diagnostics');
      if (diagnostics && args.indexOf('--diagnostics') !== args.lastIndexOf('--diagnostics'))
        throw starterDiagnostic('starter_argument_duplicate');
      const hostArgs = diagnostics ? args.filter(arg => arg !== '--diagnostics') : args;
      const options = parseHostArguments(hostArgs, false);
      if (evidence && !options.configuration) throw starterDiagnostic('starter_order_evidence_unavailable');
      if ((repair || gaps) && !options.configuration) throw starterDiagnostic('starter_activation_repair_refused');
      if (record && !options.configuration) throw starterDiagnostic('starter_renewal_result_arguments_invalid');
      const config = selectConfiguration(options.configuration);
      assertConfig(config);
      const connectionString = runtimeConnectionString(options.databaseUrl);
      if (!connectionString) throw new Error('starter_runtime_connection_required');
      const publicOrigin = config.publicOrigin ?? `http://127.0.0.1:${options.port}`;
      const { assertStoreDatabase, assertStoreDatabaseUrl } = await import('./host/demonstration-marker.ts');
      const printJob = result => {
        process.stdout.write(JSON.stringify(result) + '\n');
        if (result.code === jobsHeldCode) process.exitCode = 1;
      };
      if (command === 'mail-status' || command === 'mail-reconcile') {
        const { reconcileStoreEmail } = await import('./host/email-status.ts');
        const inspect = command === 'mail-status';
        let read;
        if (!inspect && env.OPENLUP_EMAIL_MODE === 'test') {
          const { loadOwnedEmailModule } = await import('./host/native-composition.ts');
          read = (await loadOwnedEmailModule().catch(() => undefined))?.readOwnedTestEmailStatus;
        }
        const result = await assertStoreDatabaseUrl(connectionString, config)
          .then(() => reconcileStoreEmail(connectionString, env, { inspect, read }))
          .catch(error => {
            if (installationFinding(error)) throw error;
            return { kind: 'refused', code: 'email_status_unavailable' };
          });
        process.stdout.write(JSON.stringify(result) + '\n');
        if (result.kind === 'refused' || result.result?.failures) process.exitCode = 1;
      } else if (command === 'checkout-recovery' || repair || gaps || evidence) {
        const { default: pg } = await import('pg');
        const pool = new pg.Pool({ connectionString });
        try {
          await assertStoreDatabase(pool, config);
          if (evidence) {
            const { orderEvidence } = await import('./host/acquisition-predecessors.ts');
            const result = await orderEvidence(pool, config, orderRef);
            if (!result) throw starterDiagnostic('starter_order_evidence_unavailable');
            process.stdout.write(JSON.stringify(result) + '\n');
          } else if (gaps) {
            const { listPaidActivationGaps } = await import('./host/acquisition-predecessors.ts');
            process.stdout.write(JSON.stringify(await listPaidActivationGaps(pool, config, cursor)) + '\n');
          } else if (repair) {
            const { repairPaidActivation } = await import('./host/acquisition-predecessors.ts');
            const result = await repairPaidActivation(pool, config, orderRef);
            if (!result) throw starterDiagnostic('starter_activation_repair_refused');
            process.stdout.write(JSON.stringify(result) + '\n');
            if (result.renewalAttachment !== 'complete') process.exitCode = 1;
          } else {
            const { runCheckoutRecovery } = await import('./host/paid-mail.ts');
            const { composeStoreEmail } = await import('./host/native-composition.ts');
            const delivery = await composeStoreEmail(connectionString, pool, config, { env });
            printJob(await runCheckoutRecovery({ executor: pool, config, publicOrigin, delivery }));
          }
        } finally { await pool.end(); }
      } else if (record) {
        const { recordRenewalPayment } = await import('./host/scheduled-renewal.ts');
        const result = await recordRenewalPayment(connectionString, config, payment);
        process.stdout.write(JSON.stringify(result) + '\n');
        if (result.kind === 'refused') process.exitCode = 1;
      } else {
        const { runScheduledCare, runScheduledRenewal } = await import('./host/scheduled-renewal.ts');
        let result;
        if (command === 'renewal') {
          result = await runScheduledRenewal(connectionString, config, { publicOrigin, diagnostics, email: { env } });
        } else {
          result = await runScheduledCare(connectionString, config, { publicOrigin, email: { env } });
        }
        printJob(result);
      }
    }
  } catch (error) {
    const refused = installationFinding(error);
    if (!refused && !runtimeMounted() && !repair && !gaps && !evidence && !record && command !== 'settings') throw error;
    const fallback = evidence ? 'starter_order_evidence_unavailable' : repair || gaps ? 'starter_activation_repair_failed'
      : record ? 'starter_renewal_result_failed' : 'starter_installation_failed';
    const code = runtimeFinding(error) ?? readStarterDiagnostic(error)?.code
      ?? (repair && starterGuidance(error?.message) ? error.message : fallback);
    const finding = refused ?? commandRefusal(starterDiagnostic(code), evidence ? '/order' : repair || gaps ? '/activation' : record ? '/renewal' : '/installation');
    if (json) await emit({ command, ...installReport('', [], finding) });
    else {
      process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
      process.exitCode = 2;
    }
  }
} else if (command === 'jobs' || command === 'delivery') {
  let handoff, unlock;
  try {
    const delivery = command === 'delivery';
    let jobsAction = 'status', heldAt, jobsDatabaseUrl, holdReason, fenceWebhooks = false, rest;
    if (delivery) {
      const release = args[0] === 'apply';
      rest = release ? args.slice(3) : args[0] === 'preview' ? args.slice(2) : args;
      if (!rest.includes('--configuration') || (release && !/^[0-9a-f]{64}$/u.test(args[2] ?? '')))
        throw starterDiagnostic('starter_argument_value_required');
      if (release && (!args[1] || args[1].startsWith('--'))) throw starterDiagnostic('starter_argument_value_required');
    } else {
      if (args[0] === 'release') {
        jobsAction = 'release';
        heldAt = args[1];
        if (!heldAt || heldAt.startsWith('--')) throw starterDiagnostic('starter_argument_value_required');
        rest = args.slice(2);
      } else if (args[0] === 'hold' || args[0] === 'status') {
        jobsAction = args[0];
        rest = args.slice(1);
      } else rest = args;
      const filtered = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--database-url' || arg.startsWith('--database-url=')) {
          if (jobsDatabaseUrl !== undefined) throw starterDiagnostic('starter_argument_duplicate');
          const value = arg.startsWith('--database-url=') ? arg.slice('--database-url='.length) : rest[++i];
          if (!value || value.startsWith('--')) throw starterDiagnostic('starter_argument_value_required');
          jobsDatabaseUrl = value;
        } else if (arg === '--reason' || arg.startsWith('--reason=')) {
          if (jobsAction !== 'hold') throw starterDiagnostic('starter_argument_unknown');
          if (holdReason !== undefined) throw starterDiagnostic('starter_argument_duplicate');
          const value = arg.startsWith('--reason=') ? arg.slice('--reason='.length) : rest[++i];
          if (!value || value.startsWith('--')) throw starterDiagnostic('starter_argument_value_required');
          if (!['transfer', 'restored', 'replaced'].includes(value)) throw starterDiagnostic('starter_argument_unknown');
          holdReason = value;
        } else if (arg === '--fence-webhooks') {
          if (jobsAction !== 'hold') throw starterDiagnostic('starter_argument_unknown');
          if (fenceWebhooks) throw starterDiagnostic('starter_argument_duplicate');
          fenceWebhooks = true;
        } else filtered.push(arg);
      }
      rest = filtered;
    }
    const externalUrl = !delivery ? (jobsDatabaseUrl ?? (!runtimeMounted() ? env.DATABASE_URL?.trim() || undefined : undefined)) : undefined;
    const selected = lifecycleOptions(rest) ?? (externalUrl ? env.OPENLUP_CONFIGURATION?.trim() || undefined : undefined);
    if (runtimeMounted() || externalUrl !== undefined) {
      const { configurations, selectConfiguration } = await import('./owned/store.config.ts');
      const { assertStoreDatabase } = await import('./host/demonstration-marker.ts');
      const { connectInstaller, holdStoreJobs, readHeldJobs, releaseStoreJobs } = await import('./installation/held-jobs.ts');
      const config = selectConfiguration(selected);
      let connectionString;
      if (externalUrl !== undefined) {
        const { assertPostgresConnectionUrl } = await import('./installation/install.ts');
        connectionString = assertPostgresConnectionUrl(externalUrl);
      }
      const db = await (connectionString ? connectInstaller('', { connectionString }) : connectInstaller('neutral_store')).catch(error => {
        throw !connectionString && ['ENOENT', 'ECONNREFUSED', '57P03'].includes(error.code) ? starterDiagnostic('starter_store_not_running') : error;
      });
      try {
        await assertStoreDatabase(db, config);
        let result;
        if (delivery) {
          const { configureDelivery, deliveryRequest } = await import('./installation/delivery-settings.ts');
          const request = deliveryRequest(args);
          if (!request) throw starterDiagnostic('starter_argument_unknown');
          result = await configureDelivery(db, Object.values(configurations), request);
        } else if (jobsAction === 'hold') {
          const reason = holdReason ?? (fenceWebhooks ? 'transfer' : 'restored');
          await holdStoreJobs(db, config, { reason, backupAt: new Date().toISOString(), ...(fenceWebhooks ? { fenceWebhooks: true } : {}) });
          const { readJobsHold } = await import('./host/job-admission.ts');
          const current = await readJobsHold(db);
          result = current && current !== 'unreadable'
            ? { held: true, backupAt: current.backupAt, heldAt: current.heldAt, reason: current.reason,
              ...(current.fenceWebhooks ? { fenceWebhooks: true } : {}), release: { command: `./lifecycle jobs release ${current.heldAt}` } }
            : await readHeldJobs(db, config, connectionString ? null : connectInstaller);
        } else {
          const compare = connectionString ? null : connectInstaller;
          result = jobsAction === 'release' ? await releaseStoreJobs(db, config, heldAt, compare) : await readHeldJobs(db, config, compare);
        }
        await new Promise((done, fail) => process.stdout.write(JSON.stringify(result, null, 2) + '\n', error => error ? fail(error) : done()));
        if (result.kind === 'refused') process.exitCode = 1;
      } finally { await db.end(); }
    } else {
      checkDocker(dockerPrerequisites);
      if (delivery ? args[0] === 'apply' : jobsAction === 'release' || jobsAction === 'hold') { await admitProjectState(); unlock = await lockProjectOperation(); }
      const project = await recordedProject();
      if (!project) throw starterDiagnostic('starter_store_not_running');
      assertProjectFolder(project, true);
      handoff = prepareRuntimeHandoff(project, [root]);
      const { status, error } = spawnSync('docker', ['compose', '--project-name', project, 'run', '--rm', '--no-deps', '-T', 'installation',
        'node', 'lifecycle.mjs', command, ...args], { cwd: root, env: { ...env, ...handoff.environment }, stdio: ['ignore', 'inherit', 'inherit'] });
      if (error) throw error;
      process.exitCode = status ?? 1;
    }
  } catch (error) {
    const finding = commandRefusal(error, command === 'delivery' ? '/delivery' : '/jobs', true);
    if (command === 'jobs' && json) {
      await emit({ command: 'jobs', ...installReport('', [], finding) });
    } else if (command === 'delivery' && finding.code.startsWith('starter_argument_')) {
      process.stderr.write('Use ./lifecycle delivery [preview <mode> | apply <mode> <revision>] --configuration <id>. Modes: off, shadow, protect, auto_align.\n');
      process.exitCode = 2;
    } else {
      process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
      if (command === 'delivery' && !installationFinding(error) && !readStarterDiagnostic(error))
        process.stderr.write('Check the database control, recorded delivery history and installer permissions. After maintenance, inspect the mode again before retrying.\n');
      process.exitCode = 2;
    }
  } finally { try { handoff?.cleanup(); } finally { await unlock?.(); } }
} else if (command === 'operator' && runtimeMounted()) {
  // Internal entry inside the application container. The host command below adds the rosters as the database owner.
  const { createPostgresOperatorIdentityStore } = await import('@openlup/platform/identity');
  const operators = createPostgresOperatorIdentityStore({ connectionString: runtimeConnectionString() });
  let state = 'invited';
  try { await operators.bootstrapFirstAdministrator({ email: args[0] }); }
  catch (error) {
    if (error?.message !== 'OPERATOR_BOOTSTRAP_ALREADY_INITIALIZED') throw error;
    state = 'initialized';
  } finally { await operators.close(); }
  process.stdout.write(state + '\n');
} else if (command === 'operator' || command === 'sign-in-code') {
  try {
    const [email, ...rest] = args;
    if (!email || email.startsWith('--')) throw starterDiagnostic('starter_argument_value_required');
    if (rest.length) throw starterDiagnostic('starter_argument_unknown');
    assertOperatorEmail(email);
    checkDocker(dockerPrerequisites);
    const recorded = await recordedProject();
    const project = recorded ?? composeConfig({ args: ['compose'], env }).name;
    assertProjectFolder(project, recorded);
    const compose = { args: ['compose', '--project-name', project], env };
    const notRunning = ({ stderr }) => /is not running|no such service|no container found/iu.test(stderr ?? '') ? 'starter_store_not_running' : undefined;
    if (command === 'sign-in-code') {
      const raw = composeRun(compose, ['exec', '-T', '--user', 'node', 'application', 'sh', '-c',
        'test ! -e .context/captured-messages/identity.jsonl || cat .context/captured-messages/identity.jsonl; test ! -e .context/captured-messages/identity-events.jsonl || cat .context/captured-messages/identity-events.jsonl'], undefined, notRunning).stdout;
      const normalized = email.toLowerCase();
      const rows = raw.split('\n').filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const issued = rows.filter(row => row?.event !== 'code_not_issued' && typeof row?.email === 'string'
        && row.email.toLowerCase() === normalized && typeof row.expiresAt === 'string');
      const suppressed = rows.filter(row => row?.event === 'code_not_issued' && typeof row?.email === 'string'
        && row.email.toLowerCase() === normalized && typeof row.at === 'string');
      const now = Date.now();
      const message = issued.at(-1);
      const recentHourIssued = issued.filter(row => Date.parse(row.expiresAt) > now - 3_000_000);
      const lastIssuedAt = message ? Date.parse(message.expiresAt) - 600_000 : -Infinity;
      const latestSuppressed = suppressed.at(-1);
      const suppressedAt = latestSuppressed ? Date.parse(latestSuppressed.at) : NaN;
      const recentSuppressedAfterLast = Number.isFinite(suppressedAt) && suppressedAt > now - 3_600_000 && suppressedAt > lastIssuedAt;
      if (!message || Date.parse(message.expiresAt) <= now) {
        if (recentHourIssued.length >= 5) {
          const oldestInCap = recentHourIssued.map(row => Date.parse(row.expiresAt) - 600_000).sort((a, b) => a - b).at(-5);
          const windowOpensAt = new Date((oldestInCap ?? now) + 3_600_000).toISOString();
          throw refusal('starter_sign_in_code_rate_limited', '/operator',
            `No valid code for ${email}; ${recentHourIssued.length} codes were already issued in the last hour.`,
            `Sign-in code issuance is limited to 1 code per minute and 5 per hour per address; the oldest counted code leaves the 1-hour window at ${windowOpensAt}.`,
            `Wait until ${windowOpensAt} before requesting a new code, and reuse an authenticated session or Playwright storageState across repeated local runs.`,
            `After ${windowOpensAt}, request a new code and repeat \`./lifecycle sign-in-code ${email}\` within ten minutes.`);
        }
        if (recentSuppressedAfterLast) {
          throw refusal('starter_sign_in_code_missing', '/operator',
            `No valid code for ${email}; a sign-in code request at ${latestSuppressed.at} was not issued.`,
            'Issuance is limited to 1 code per minute and 5 per hour per address, and operator sign-in requires an existing operator roster entry.',
            `Wait a minute for the 1-per-minute cooldown (or up to an hour after five codes), verify the operator exists with \`./lifecycle operator ${email}\` if signing in to the operator panel, and reuse an authenticated session or Playwright storageState across repeated local runs.`,
            `Request a new code and repeat \`./lifecycle sign-in-code ${email}\` within ten minutes.`);
        }
        throw starterDiagnostic('starter_sign_in_code_missing');
      }
      if (recentSuppressedAfterLast) {
        const reason = recentHourIssued.length >= 5
          ? 'the 5-per-hour code cap was reached'
          : 'the 1-per-minute cooldown, 5-per-hour cap, or account eligibility blocked it';
        process.stderr.write(`Warning: a newer code request at ${latestSuppressed.at} was not issued (${reason}); returning the previous unexpired code. Reuse an authenticated session or Playwright storageState across repeated local runs.\n`);
      }
      process.stderr.write(`${message.code ? '6-digit code' : 'Token for the token form'}, valid until ${message.expiresAt}\n`);
      process.stdout.write((message.code ?? message.token) + '\n');
    } else {
      await bootstrapStoreOperator(compose, email, notRunning);
      // The port of the running container, because this shell may not have the variable that chose it.
      const [container] = composeRun(compose, ['ps', '--format', 'json', 'application'], undefined, notRunning).stdout.trim().split('\n')
        .flatMap(line => line ? JSON.parse(line) : []);
      const port = container?.Publishers?.find(entry => entry.PublishedPort)?.PublishedPort;
      if (!port) throw starterDiagnostic('starter_store_not_running');
      const { routes } = await import('./shared/routes.ts');
      const { market } = await import('./owned/market.config.ts');
      process.stdout.write(`The operator is ready.
1. Open http://127.0.0.1:${port}${routes.admin[market.defaultLocale]} and request a code for ${email}.
2. Read the code with \`./lifecycle sign-in-code ${email}\` and enter it on the page.
`);
    }
  } catch (error) {
    const finding = commandRefusal(error, '/operator', true);
    process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
    process.exitCode = 2;
  }
} else if (command === 'down') {
  let unlock;
  try {
    await admitProjectState();
    unlock = await lockProjectOperation();
    const recorded = await recordedProject(), selected = env.COMPOSE_PROJECT_NAME;
    if (recorded && selected && recorded !== selected) throw starterDiagnostic('starter_runtime_project_mismatch');
    const project = recorded ?? composeConfig({ args: ['compose'], env }).name;
    assertProjectFolder(project, recorded);
    const result = composeRun({ args: ['compose', '--project-name', project], env }, ['down']);
    composeOutput(result.stdout + result.stderr);
    if (recorded) await rm(projectFile, { force: true });
  } catch (error) {
    const { code, fix } = commandRefusal(error, '/installation');
    process.stderr.write(`${code}\nFix: ${fix}\n`);
    process.exitCode = 2;
  } finally { await unlock?.(); }
} else if (command === 'backup' || command === 'restore') {
  // Loaded on demand, so that every other command starts without it.
  const commands = await import('./lifecycle-backup.mjs');
  try {
    await commands[command](args, { root, admitProjectState, lockProjectOperation, recordedProject, recordProject, composeOutput, assertProjectFolder, assertDatabaseStorage,
      async selectConfiguration(id) {
        const owner = await import('./owned/store.config.ts');
        if (id !== undefined && owner.configurations && !Object.hasOwn(owner.configurations, id)) throw starterDiagnostic('starter_configuration_unknown');
        return owner.selectConfiguration(id);
      } });
  } catch (error) {
    const finding = commandRefusal(error, '/' + command);
    process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
    process.exitCode = 2;
  }
} else if (['restore-prepare', 'restore-check', 'restore-hold', 'restore-put-back'].includes(command)) {
  // Internal one-shot Compose entries of `restore`.
  Reflect.set(globalThis, Symbol.for('openlup.neutral-store.install-entry'), true);
  try {
    const backupAt = ['restore-check', 'restore-hold'].includes(command) ? args.shift() : undefined;
    const config = (await import('./owned/store.config.ts')).selectConfiguration(lifecycleOptions(args));
    const installation = await import('./installation/install.ts');
    const { connectInstaller, holdStoreJobs, putBackStoreJobs } = await import('./installation/held-jobs.ts');
    const { readJobsHold } = await import('./host/job-admission.ts');
    const on = async (database, work) => {
      const db = await connectInstaller(database);
      try { return await work(db); } finally { await db.end(); }
    };
    if (command === 'restore-prepare') await (await installation.bootstrapDemonstration(config, process.stderr)).close();
    else if (command === 'restore-check') {
      await installation.installRestoredStore(config, process.stderr);
      // A store that is held already can miss more than this backup does, so the older time counts. A damaged one cannot tell.
      const held = await on('neutral_store', readJobsHold).catch(() => undefined);
      await on('neutral_store_incoming', db => holdStoreJobs(db, config, { reason: 'restored', backupAt: held?.backupAt < backupAt ? held.backupAt : backupAt }));
    } else if (command === 'restore-hold') {
      // A restored store misses payments, also when this restore never finishes, so it keeps that reason.
      const held = await on('neutral_store', readJobsHold).catch(() => undefined);
      const before = await on('neutral_store', db => holdStoreJobs(db, config, { reason: held?.reason === 'restored' ? 'restored' : 'replaced', backupAt }));
      await new Promise(done => process.stdout.write(JSON.stringify(before) + '\n', done));
    } else {
      const { text } = await import('node:stream/consumers');
      const before = JSON.parse(await text(process.stdin));
      await on('neutral_store', db => putBackStoreJobs(db, before));
    }
  } catch (error) {
    process.stderr.write(installationReport(installationFailure(error)));
    if (!installationFinding(error) && error instanceof Error) process.stderr.write(error.message.slice(0, installationHintLimit) + '\n');
    process.exitCode = 2;
  }
  process.exit(process.exitCode ?? 0);
} else if (command === 'verify' || command === 'readiness') {
  await runReadinessCommand(command, args);
} else if (command === 'upgrade') {
  if (['plan', 'apply', 'impact'].includes(args[0])) {
    const binary = resolve(root, 'node_modules/.bin/openlup');
    try { await access(binary); }
    catch { throw new Error('starter_installed_upgrade_unavailable'); }
    delegate(binary, ['upgrade', ...args]);
  } else {
    try {
      const { starterUpgrade } = await import('./starter-upgrade.mjs');
      const lifecycle = await import('@openlup/platform/lifecycle').catch(() => {
        throw starterDiagnostic('starter_installed_upgrade_unavailable');
      });
      process.exitCode = await starterUpgrade(root, args, starterOrigin, lifecycle);
    } catch (error) {
      const finding = commandRefusal(error, '/upgrade');
      process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
      process.exitCode = 2;
    }
  }
} else if (command === 'ownership') {
  process.stdout.write(await readFile(resolve(root, 'ownership.json'), 'utf8'));
} else if (command === 'origin') {
  try {
    if (args.length) throw starterDiagnostic('starter_argument_unknown');
    process.stdout.write(JSON.stringify(await starterOrigin()) + '\n');
  } catch (error) {
    const finding = commandRefusal(error, '/arguments');
    process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
    process.exitCode = 2;
  }
} else if (command === 'help' || command === '--help' || command === '-h') {
  process.stdout.write(lifecycleHelp);
  process.exitCode = 0;
} else {
  process.stderr.write(lifecycleHelp);
  process.exitCode = 2;
}

async function probeApplicationStatus(project, configId) {
  try {
    const ps = spawnSync('docker', ['compose', '--project-name', project, 'ps', '--format', 'json', 'application'],
      { cwd: root, env, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (ps.status !== 0 || !ps.stdout?.trim()) return undefined;
    const [container] = ps.stdout.trim().split('\n').flatMap(line => line ? JSON.parse(line) : []);
    const port = container?.Publishers?.find(entry => entry?.PublishedPort > 0)?.PublishedPort;
    if (!Number.isInteger(port) || port <= 0) return undefined;
    let targetOrigin = `http://127.0.0.1:${port}`;
    if (configId) {
      const owner = await import('./owned/store.config.ts').catch(() => undefined);
      const pub = owner?.configurations?.[configId]?.publicOrigin;
      if (typeof pub === 'string' && pub) targetOrigin = pub;
    }
    const url = new URL(targetOrigin);
    const { request } = await import('node:http');
    const body = await new Promise((resolveBody) => {
      const req = request({
        host: '127.0.0.1', port, path: actionPath('application.status'), method: 'POST', timeout: 2_000,
        headers: { host: url.host, origin: url.origin, 'x-starter-request': '1', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      }, res => {
        if (res.statusCode !== 200) { res.resume(); resolveBody(undefined); return; }
        let bytes = 0;
        const chunks = [];
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 256 * 1024) { req.destroy(); resolveBody(undefined); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try { resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolveBody(undefined); }
        });
      });
      req.on('error', () => resolveBody(undefined));
      req.on('timeout', () => { req.destroy(); resolveBody(undefined); });
      req.end('{}');
    });
    if (body?.ok !== true || body?.replayed === true || !body.value || !Array.isArray(body.value.bindings)) return undefined;
    if (body.value.dataMode !== 'database' && body.value.dataMode !== 'preview') return undefined;
    const configuration = typeof body.value.configuration === 'string' && body.value.configuration ? body.value.configuration : undefined;
    if (!configuration) return undefined;
    const boundOperations = [...new Set(body.value.bindings
      .filter(b => b && typeof b === 'object' && b.bound === true && typeof b.operation === 'string')
      .map(b => b.operation))];
    return { configuration, boundOperations };
  } catch { return undefined; }
}

function execBackgroundStatus(project, configId) {
  const probe = spawnSync('docker', ['compose', '--project-name', project, 'exec', '-T', 'application',
    'node', 'lifecycle.mjs', 'background-status', '--no-wait', ...(configId ? ['--configuration', configId] : [])],
    { cwd: root, env, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (probe.status !== 0 || !probe.stdout?.trim()) return undefined;
  const parsed = JSON.parse(probe.stdout.trim());
  return typeof parsed?.worker === 'boolean' ? parsed : undefined;
}

async function probeLocalBackgroundStatus(configId) {
  try {
    const project = await recordedProject();
    if (!project) return undefined;
    let parsed = execBackgroundStatus(project, configId);
    if (!parsed) return undefined;
    let configuration = typeof parsed.configuration === 'string' ? parsed.configuration : configId ?? '';
    if (configId && configuration && configuration !== configId) return { configuration, project, worker: false };
    const liveStatus = await probeApplicationStatus(project, configuration || configId);
    if (liveStatus && configuration && liveStatus.configuration !== configuration) {
      if (configId) return { configuration: liveStatus.configuration, project, worker: false };
      const rechecked = execBackgroundStatus(project, liveStatus.configuration);
      if (rechecked && rechecked.configuration === liveStatus.configuration) {
        parsed = rechecked;
        configuration = liveStatus.configuration;
      }
    }
    const effectiveConfig = configuration || liveStatus?.configuration || '';
    const boundOperations = liveStatus && effectiveConfig && liveStatus.configuration === effectiveConfig
      ? liveStatus.boundOperations : undefined;
    return {
      configuration: effectiveConfig,
      project, worker: parsed.worker,
      ...(parsed.hold ? { hold: parsed.hold } : {}),
      ...(parsed.stockAvailability ? { stockAvailability: parsed.stockAvailability } : {}),
      ...(boundOperations ? { boundOperations } : {}),
    };
  } catch { return undefined; }
}

async function readLocalProofWithLiveStock(kit, tier, targetUrl) {
  const anyStaticEmpty = p => {
    const c = p.configurations?.[p.configuration], q = c?.purchase?.stock?.quantities;
    return Boolean(c && q && c.offer.products.some(item => !(q[item.sku] > 0)));
  };
  let proof;
  try {
    proof = await kit.readStorefrontProof(root, tier, undefined, targetUrl, {});
  } catch (error) {
    if (targetUrl || installationFinding(error)?.code !== 'starter_storefront_selection_unsellable') throw error;
    const bg = await probeLocalBackgroundStatus();
    if (!bg?.configuration || !bg.stockAvailability || !Object.keys(bg.stockAvailability).length) throw error;
    const recovered = await kit.readStorefrontProof(root, tier, undefined, targetUrl, bg.stockAvailability);
    if (recovered.configuration !== bg.configuration) throw error;
    return { proof: recovered, liveStock: bg.stockAvailability };
  }
  if (!targetUrl && anyStaticEmpty(proof)) {
    const bg = await probeLocalBackgroundStatus(proof.configuration);
    if (bg?.configuration === proof.configuration && bg.stockAvailability && Object.keys(bg.stockAvailability).length) {
      const validated = await kit.readStorefrontProof(root, tier, undefined, targetUrl, bg.stockAvailability);
      return { proof: validated, liveStock: bg.stockAvailability };
    }
  }
  return { proof, liveStock: undefined };
}

async function runReadinessCommand(cmd, argv) {
  let target = (env.OPENLUP_VERIFY_TARGET ?? '').trim() || 'local';
  try {
    const explicitApp = cmd === 'verify' && argv.some(arg => arg === '--app' || arg.startsWith('--app='));
    let configuration;
    const forwarded = [];
    if (explicitApp) {
      forwarded.push(...argv);
    } else {
      const { value: cfg, rest: r1 } = takeOption(argv, '--configuration');
      const { value: tgt, rest: r2 } = takeOption(r1, '--target');
      configuration = cfg;
      if (tgt !== undefined) target = tgt.trim() || 'local';
      if (cmd === 'readiness') {
        const { value: checkout, rest: r3 } = takeOption(r2, '--checkout');
        let jsonSeen = false;
        for (const arg of r3) {
          if (arg === '--json') { if (jsonSeen) throw starterDiagnostic('starter_argument_duplicate'); jsonSeen = true; forwarded.push(arg); }
          else if (arg === '--help') forwarded.push(arg);
          else throw starterDiagnostic('starter_argument_unknown');
        }
        if (checkout) forwarded.push('--checkout', checkout);
      } else {
        forwarded.push(...r2);
      }
      if (configuration !== undefined) {
        const owner = await import('./owned/store.config.ts');
        if (owner.configurations && !Object.hasOwn(owner.configurations, configuration))
          throw starterDiagnostic('starter_configuration_unknown');
      }
    }
    const binary = await resolveOpenlupBinary();
    const childEnv = { ...env };
    if (!explicitApp) {
      delete childEnv.OPENLUP_STOREFRONT_TARGET_URL;
      childEnv.OPENLUP_VERIFY_TARGET = target;
      if (configuration) childEnv.OPENLUP_VERIFY_CONFIGURATION = configuration;
      else delete childEnv.OPENLUP_VERIFY_CONFIGURATION;
      if (!childEnv.OPENLUP_STARTER_BACKGROUND_STATUS) {
        const bg = await probeLocalBackgroundStatus(configuration);
        if (bg) childEnv.OPENLUP_STARTER_BACKGROUND_STATUS = JSON.stringify(bg);
      }
    }
    const verifyArgs = ['verify', ...forwarded, ...(explicitApp ? [] : ['--app', `./${managedPrefix}verification-input.ts`])];
    if (cmd === 'readiness' && json) {
      const result = spawnSync(binary, verifyArgs, { cwd: root, env: childEnv, stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (result.error) throw result.error;
      const out = result.stdout ?? '', trimmed = out.trim();
      let written = out;
      if (trimmed && !trimmed.includes('\n')) {
        try {
          const doc = JSON.parse(trimmed);
          if (doc && typeof doc === 'object' && !Array.isArray(doc)) { doc.command = 'readiness'; written = JSON.stringify(doc) + '\n'; }
        } catch { /* Preserve non-JSON stdout unchanged. */ }
      }
      if (written) process.stdout.write(written);
      process.exitCode = result.status ?? 1;
    } else {
      delegate(binary, verifyArgs, childEnv);
    }
  } catch (error) {
    const finding = commandRefusal(error, '/arguments', true);
    if (json) {
      await emit({
        formatVersion: 1, command: cmd, mode: target === 'local' ? 'local' : 'external', target,
        status: 'unknown', state: 'unknown', notForLive: true, profileExclusions: [], items: [],
        proof: { buildDigest: null, configDigest: null, origin: null, mode: null, version: null, time: null, scope: null, matched: false },
        nextAction: { type: 'run', code: finding.code, observed: finding.observed, cause: finding.cause, command: finding.recheck, recheck: finding.recheck },
        exitCode: 2, findings: [finding],
      });
    } else {
      process.stderr.write(installationReport(refusal(finding.code, finding.path, finding.observed, finding.cause, finding.fix, finding.recheck)));
      process.exitCode = 2;
    }
  }
}

/** Check the configuration that the settings command itself selects. */
async function settingsDatabaseUrl(argv) {
  const { parseArgs } = await import('node:util');
  const { selectConfiguration } = await import('./owned/store.config.ts');
  const { assertStoreDatabaseUrl } = await import('./host/demonstration-marker.ts');
  const { values } = parseArgs({ args: argv, strict: false, allowPositionals: true, options: { configuration: { type: 'string' } } });
  let config;
  try { config = selectConfiguration(values.configuration); }
  catch { return runtimeUrl; } // The settings command refuses an unknown configuration before it reads the database.
  try { await assertStoreDatabaseUrl(runtimeConnectionString(), config); }
  catch (error) {
    if (installationFinding(error)) throw error;
    // Without a marker answer, give the settings command an address that never answers, so that it reports its usual failure.
    return 'postgresql://starter_runtime@127.0.0.1:1/neutral_store';
  }
  return runtimeUrl;
}

function safePrompt(value) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
}

async function catalogueApply(argv) {
  const receipts = [], refusals = [];
  let terminal, invocation, repriceStarted, recovery, freshReprice;
  let activity = 'catalogue apply';
  let path = '/arguments';
  const unavailable = 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE';
  const deny = (code, details = {}, cause, hostCode) => {
    throw Object.assign(catalogueApplyRefusal({ code, path, ...details }, cause), { hostCode });
  };
  const refusalFinding = (error, subject) => error?.finding ?? catalogueApplyRefusal({
    code: readStarterDiagnostic(error)?.code ?? unavailable, path, subject }, error).finding;
  const report = failure => {
    if (failure) refusals.push(failure);
    const findings = refusals.map(finding => {
      const cause = finding.code === 'starter_catalogue_reprice_readback_unverified'
        ? finding.reason && catalogueApplyRefusal({ code: finding.reason, path: finding.path }).finding : finding;
      const fix = cause && catalogueApplyFix(cause, { activity, invocation, freshReprice, repriceStarted });
      if (repriceStarted) return { ...finding, fix: fix ? `${fix} ${recovery}` : recovery,
        recheck: 'Check the default report for the entry and subscription figure.' };
      return { ...finding, fix };
    });
    return { formatVersion: 1, command: 'catalogue apply', state: findings.length ? 'violated' : 'satisfied',
      exitCode: findings.length ? 2 : 0, receipts, findings };
  };
  try {
    const [verb, ...options] = argv;
    const modes = options.filter(option => ['--prepare-only', '--copy', '--reprice'].includes(option));
    if (verb !== 'apply' || modes.length > 1) deny('starter_argument_unknown');
    const [mode] = modes;
    const sharedFlags = options.filter(option => option !== mode);
    const { assertConfig, parseStarterPort } = await import('./shared/config.ts');
    const config = ownedConfiguration(await import('./owned/store.config.ts'), lifecycleOptions(sharedFlags));
    assertConfig(config);
    const port = parseStarterPort(env.OPENLUP_STARTER_PORT || undefined, config.publicOrigin === undefined);
    const npmApply = npmSilent ? 'npm run --silent catalogue:apply' : 'npm run catalogue:apply';
    const applyCommand = flags => [npmApply, ...(flags.length ? ['--', ...flags.map(flag =>
      /^[a-z0-9_-]+$/iu.test(flag) ? flag : "'" + flag.replaceAll("'", "'\\''") + "'")] : [])].join(' ');
    invocation = applyCommand(options);
    if (mode === '--copy') activity = 'presentation copy';
    if (mode === '--reprice') activity = '--reprice';
    freshReprice = mode === '--reprice' ? invocation : applyCommand([...sharedFlags, '--reprice']);
    recovery = repriceRecovery(applyCommand(sharedFlags), freshReprice);
    const [owned, { buildCatalogReleaseDraftV3 }, { canonicalCatalogDraftJson }, pricing, { mapStarterPresentation }, { digestStarterMedia }] = await Promise.all([
      import('./owned/catalogue.ts'), import('@openlup/platform/catalog'), import('@openlup/platform/catalog/contracts'),
      import('@openlup/platform/pricing'), import('./shared/catalogue-presentation.ts'), import('./host/catalogue-media.ts'),
    ]);
    const hash = value => createHash('sha256').update(canonicalCatalogDraftJson(value)).digest('hex');
    const same = (left, right) => canonicalCatalogDraftJson(left) === canonicalCatalogDraftJson(right);
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
    path = 'catalogueProduct';
    if (!Object.hasOwn(owned, 'catalogueProduct')) deny('OPENLUP_E_CATALOGUE_PRODUCT_REQUIRED');
    const { draftId, product, basePrices, copyPresentation } = JSON.parse(canonicalCatalogDraftJson(owned.catalogueProduct));
    if (typeof draftId !== 'string' || !uuid.test(draftId)) deny('starter_input_invalid', { path: 'draftId' });
    const { release, activation } = buildCatalogReleaseDraftV3(product);
    const skus = release.payload.skus;
    const productId = release.payload.product.id;
    const presentation = mapStarterPresentation(release.payload.product.sharedContent.presentation);
    const copy = mode === '--copy' ? mapStarterPresentation(copyPresentation) : undefined;
    if (!presentation || (mode === '--copy' && !copy))
      deny('starter_catalogue_presentation_invalid', { path: mode === '--copy' ? 'copyPresentation' : 'product.presentation' });
    async function bindMedia(payload, mediaRef, path) {
      if (!mediaRef) { delete payload.publication.evidence.media; return; }
      const revisionDigest = await digestStarterMedia(mediaRef);
      if (!revisionDigest) deny(revisionDigest === null ? 'catalog_publication_media_validation_unavailable' : 'starter_catalogue_media_invalid', { path });
      payload.publication.evidence.media = payload.skus.map(({ code, assetRefs }) => ({
        skuCode: code, mediaRef, assetRefs: assetRefs ?? [], revisionDigest,
      }));
    }
    if (presentation.media) {
      await bindMedia(activation.payload, presentation.media, 'product.presentation.mediaRef');
      activation.digest = hash(activation.payload);
    }
    path = 'basePrices';
    if (!basePrices || typeof basePrices !== 'object' || Array.isArray(basePrices)
      || Object.keys(basePrices).length !== skus.length || !skus.every(({ code }) => Object.hasOwn(basePrices, code)))
      deny('OPENLUP_E_CATALOGUE_BASE_PRICES_MISMATCH');
    for (const { code } of skus) {
      const amount = basePrices[code];
      if (!Number.isInteger(amount) || amount < 1 || amount > pricing.CATALOG_PRICE_SETUP_MAX_MINOR)
        deny('starter_catalogue_price_invalid', { subject: code });
    }
    const stages = ['release', 'activation', 'copy'];
    function makeStage(stage, artifact, head) {
      const index = stages.indexOf(stage);
      const save = { action: index === 0 ? 'create' : 'revise', draftId, expectedRevision: index, payload: artifact.payload };
      if (Buffer.byteLength(JSON.stringify(save)) > 65_536) deny('starter_catalogue_save_too_large', { path: `${stage}.save` });
      return { stage, revision: index + 1, save, head, saveKey: hash([stage, 'save', draftId, index, artifact.digest]),
        key: action => hash([stage, action, draftId, artifact.digest, head]) };
    }
    const first = makeStage('release', release, null);
    makeStage('activation', activation, null);
    if (!process.stdin.isTTY || !process.stderr.isTTY) deny('OPENLUP_E_CATALOGUE_TERMINAL_REQUIRED', { path: '/terminal' });
    const origin = config.publicOrigin ?? `http://127.0.0.1:${port}`;
    let cookie, expiresAt, operator;
    async function request(operation, body, key = hash([operation, body]), sessionCookie, sku) {
      const unavailableCodes = ['host_binding_required', 'starter_dependency_unavailable', 'starter_operation_unknown',
        'price_setup_dependency_unavailable', 'store_unavailable'];
      let response, result;
      try {
        if (mode === '--reprice' && operation === 'operator.catalogPublication' && body.action === 'price-apply')
          repriceStarted = true;
        response = await fetch(new URL(actionPath(operation), origin), { method: 'POST', redirect: 'error',
          headers: { Origin: origin, 'X-Starter-Request': '1', 'Content-Type': 'application/json', 'Idempotency-Key': key,
            ...(sessionCookie ? { Cookie: sessionCookie } : {}) }, body: JSON.stringify(body) });
        result = await response.json();
      } catch (error) { deny(unavailable, { subject: sku }, error); }
      if (result?.ok === true && response.ok) return { value: result.value, cookie: response.headers.get('set-cookie') };
      const code = result?.code;
      const guidance = ['observed', 'cause', 'fix', 'recheck'].every(field => typeof result?.[field] === 'string') ? result : undefined;
      const details = { ...(result?.path && { path: result.path }), subject: sku ?? result?.subject, reason: result?.reason ?? (sku && code),
        issues: result?.issues, message: result?.message, guidance };
      deny(typeof code === 'string' && !unavailableCodes.includes(code) ? code : unavailable, details,
        undefined, typeof code === 'string' ? code : undefined);
    }
    path = 'catalogue.demoTarget';
    const { value: demo } = await request('catalogue.demoTarget', {});
    if (!demo?.marked || demo.configurationId !== config.id) deny('starter_seed_demonstration_database_required');
    const [{ createInterface }, { Writable }] = await Promise.all([import('node:readline/promises'), import('node:stream')]);
    let privateInput = false;
    const output = new Writable({ write(chunk, _encoding, done) {
      if (privateInput) done();
      else process.stderr.write(chunk, done);
    } });
    terminal = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
    const stopped = new AbortController();
    terminal.on('close', () => stopped.abort());
    async function ask(prompt, hidden = false) {
      privateInput = hidden;
      if (hidden) process.stderr.write(prompt);
      try { return await terminal.question(hidden ? '' : prompt, { signal: stopped.signal }); }
      catch { deny(path === 'auth.operator' ? 'starter_catalogue_sign_in_incomplete' : 'OPENLUP_E_CATALOGUE_CONFIRMATION_INVALID'); }
      finally {
        privateInput = false;
        if (hidden) process.stderr.write('\n');
      }
    }
    async function signIn() {
      const priorPath = path;
      path = 'auth.operator';
      const email = await ask(`Email for the active administrator account or current invitation (configured currency ${config.market.currency}): `);
      await request('auth.operator', { email }, hash(['challenge', Date.now()]));
      process.stderr.write(`${operatorChallengeGuidance}\n`);
      const token = await ask('Operator token (hidden): ', true);
      const login = await request('auth.operator', { token }, hash(['redeem', Date.now()]));
      const nextCookie = login.cookie?.split(';', 1)[0];
      const nextExpiry = Date.parse(login.value?.expiresAt);
      if (!/^starter_session=[A-Za-z0-9_-]{43}$/u.test(nextCookie ?? '') || !Number.isFinite(nextExpiry)) deny(unavailable);
      path = 'price-target';
      const { value } = await request('operator.catalogPublication', { action: 'price-target' }, undefined, nextCookie);
      if (operator && operator.actorId !== value.actorId) deny('operator_required');
      if (operator && mode === '--reprice' && operator.priceListId !== value.priceListId)
        deny('starter_catalogue_reprice_review_required');
      if (operator && mode !== '--reprice' && !same(operator, value)) deny('starter_catalogue_d2c_policy_required');
      operator ??= value;
      cookie = nextCookie;
      expiresAt = nextExpiry;
      path = priorPath;
    }
    async function action(operation, body, key, sku) {
      if (Date.now() >= expiresAt) await signIn();
      return (await request(operation, body, key, cookie, sku)).value;
    }
    const publish = (body, key, sku) => action('operator.catalogPublication', body, key, sku);
    const drafts = (body, key) => action('operator.catalogDrafts', body, key);
    await signIn();
    const { currency, priceListId, policy, actorId } = operator;
    const positivePrice = code => pricing.deriveSubscriptionUnitPrice(basePrices[code], policy) > 0;
    function requirePositivePrices() {
      path = 'basePrices';
      for (const { code } of skus)
        if (!positivePrice(code)) deny('starter_catalogue_derived_price_zero', { subject: code });
    }
    const prices = [];
    const record = (stage, outcome, draftRevision, head, items = prices) => receipts.push({ stage, outcome, productId, draftId,
      draftRevision, head, currency, prices: [...items] });
    function verifyDraft(saved, step) {
      if (!saved || saved.draftId !== draftId || saved.productId !== productId || saved.revision !== step.revision
        || saved.actorId !== actorId || saved.commandKey !== step.saveKey || !same(saved.payload, step.save.payload))
        deny('publication_draft_advanced');
    }
    function requireIssuer(receipt) {
      if (receipt.actorId !== actorId) deny('starter_catalogue_publication_actor_mismatch');
    }
    async function issued(step, receipt, verifyIssuer = true) {
      if (!uuid.test(receipt.actorId ?? '') || receipt.productId !== productId || receipt.commandKey !== step.key('publish')
        || !same(receipt.previousHead, step.head) || receipt.head.revision !== step.revision
        || receipt.head.documentDigest !== step.save.payload.product.documentRevision.digest) deny('catalog_publication_receipt_invalid');
      const exact = await publish({ action: 'exact', head: receipt.head });
      if (exact.product?.id !== productId || !same(exact.head, receipt.head)) deny('catalog_publication_receipt_invalid');
      if (verifyIssuer) requireIssuer(receipt);
      return receipt.head;
    }
    async function lookup(step, verifyIssuer = true) {
      path = `${step.stage}.publish`;
      const result = await publish({ action: 'receipt', productId, commandKey: step.key('publish') });
      if (result.outcome !== 'found') return null;
      const head = await issued(step, result.receipt, verifyIssuer);
      record(path, 'observed', step.revision, head);
      return result.receipt;
    }
    async function runStage(step, observed, prepareOnly = false) {
      const { stage, revision, head, save, saveKey, key } = step;
      const note = (name, outcome, next = head) => record(`${stage}.${name}`, outcome, revision, next);
      path = `${stage}.save`;
      if (prepareOnly && !observed) process.stderr.write('Save + Prepare writes a catalogue draft.\n');
      const result = await drafts(save, saveKey);
      verifyDraft(result.record, step);
      note('save', result.outcome);
      if (observed) return observed;
      path = `${stage}.prepare`;
      const prepared = await drafts({ action: 'prepare', draftId, expectedRevision: revision, expectedHead: head });
      const { candidateRef, candidateDigest, preparation, impact } = prepared;
      if (!same(prepared.expectedHead, head)) deny('head_conflict');
      if (!preparation?.postStateDigest || impact?.productId !== productId) {
        const issues = preparation?.structural?.issues ?? prepared.issues;
        deny(issues?.[0]?.code ?? 'publication_preparation_unavailable', { ...issues?.[0], issues });
      }
      note('prepare', 'observed');
      if (prepareOnly) return null;
      path = `${stage}.approve`;
      const display = stage === 'copy' ? copy : presentation;
      const shownPrices = prices.length ? prices : skus.map(({ code, id: skuId }) => ({ code, skuId, unitPriceMinor: basePrices[code], currency }));
      const effect = { release: 'Release the product and its draft SKUs', activation: 'Activate the priced product and SKUs', copy: 'Publish presentation only' };
      const context = { product: display.title, productId, draftId, revision, expectedHead: head, currency,
        [prices.length ? 'confirmedPrices' : 'plannedPrices']: shownPrices };
      if (await ask(`${effect[stage]}.\n${safePrompt(JSON.stringify(context))}\nType approve: `) !== 'approve')
        deny('OPENLUP_E_CATALOGUE_CONFIRMATION_INVALID');
      const candidate = { productId: impact.productId, candidateRef, candidateDigest };
      const decision = await publish({ action: 'approve', ...candidate, postStateDigest: preparation.postStateDigest }, key('approve'));
      const decisionReceipt = decision.receipt;
      if (decisionReceipt?.actorId !== actorId || decisionReceipt.productId !== productId
        || decisionReceipt.candidateRef !== candidateRef || decisionReceipt.commandKey !== key('approve')
        || decisionReceipt.candidateDigest !== candidateDigest || decisionReceipt.postStateDigest !== preparation.postStateDigest)
        deny('catalog_publication_receipt_invalid');
      note('approve', decision.outcome);
      path = `${stage}.publish`;
      const body = { action: 'publish', ...candidate, expectedHead: head, changes: [] };
      const resultOfPublish = await publish(body, key('publish'));
      const next = await issued(step, resultOfPublish.receipt);
      note('publish', resultOfPublish.outcome, next);
      return next;
    }
    async function pricePreview(variantId, code, unitPriceMinor) {
      path = 'basePrices';
      const { listEffective, priceSetup } = await publish({ action: 'price-preview', variantId, priceListId,
        ...(unitPriceMinor !== undefined && { unitPriceMinor }) }, undefined, code);
      if (listEffective === false) deny(mode === '--reprice' && !repriceStarted
        ? 'starter_catalogue_reprice_review_required' : 'price_list_not_active', { subject: code });
      if (listEffective !== true || typeof priceSetup?.hasPending !== 'boolean') deny(unavailable, { subject: code });
      const { subscription } = priceSetup;
      if (subscription?.kind !== 'derived' || subscription.revisionId !== policy.revisionId)
        deny('starter_catalogue_d2c_policy_required', { subject: code });
      if (priceSetup.hasPending) deny('starter_catalogue_price_scheduled', { subject: code });
      return priceSetup;
    }
    async function preview(sku) {
      const { code } = sku;
      const priceSetup = await pricePreview(sku.id, code);
      const unitPriceMinor = basePrices[code];
      if (priceSetup.currentCount > 1 || (priceSetup.current && priceSetup.current.unitPriceMinor !== unitPriceMinor))
        deny('expected_state_mismatch', { subject: code });
      return priceSetup.current;
    }
    function amountPreviewRefusal(error, subject) {
      const reason = error.finding?.code;
      const code = reason === 'price_list_not_active' ? 'starter_catalogue_reprice_review_required'
        : reason === 'expected_state_mismatch' ? 'starter_catalogue_price_scheduled' : undefined;
      if (!code) throw error;
      deny(code, { subject, reason: error.finding.reason ?? reason, issues: error.finding.issues });
    }
    function subscriptionFigure(subscription) {
      if (subscription?.kind === 'derived' && subscription.revisionId && subscription.derivedUnitPriceMinor > 0)
        return { policyRevisionId: subscription.revisionId, subscriptionUnitPriceMinor: subscription.derivedUnitPriceMinor };
    }
    async function reviewPublishedPrices(active) {
      const changes = [];
      for (const { id: skuId, code } of skus) {
        try {
          const declared = basePrices[code];
          let reviewed = await pricePreview(skuId, code);
          if (reviewed.currentCount > 1) deny('base_price_ambiguous', { subject: code });
          if (!reviewed.current) deny('starter_catalogue_reprice_base_missing', { subject: code });
          if (mode === '--reprice' && reviewed.current.unitPriceMinor !== declared) {
            if (!positivePrice(code)) deny('starter_catalogue_derived_price_zero', { subject: code });
            reviewed = await pricePreview(skuId, code, declared).catch(error => amountPreviewRefusal(error, code));
          }
          const { current, subscription } = reviewed;
          if (reviewed.currentCount > 1) deny('base_price_ambiguous', { subject: code });
          if (!current) deny('starter_catalogue_reprice_base_missing', { subject: code });
          const { entryId, unitPriceMinor } = current;
          if (unitPriceMinor === declared) {
            const figure = subscriptionFigure(subscription);
            if (!figure) deny('starter_catalogue_derived_price_zero', { subject: code });
            const item = { skuId, entryId, unitPriceMinor, currency, ...figure };
            prices.push(item);
            record('price.apply', 'observed', 2, active, [item]);
            continue;
          }
          if (!reviewed.inGate) deny('starter_catalogue_reprice_requires_active', { subject: code });
          const estimate = amount => pricing.deriveSubscriptionUnitPrice(amount, { ...subscription, roundingRule: 'FLOOR_TO_QUANTUM' });
          changes.push({ code, skuId, from: { entryId, unitPriceMinor }, to: { unitPriceMinor: declared },
            subscriptionEstimate: { from: estimate(unitPriceMinor), to: estimate(declared) } });
        } catch (error) {
          const finding = { ...refusalFinding(error), subject: code };
          refusals.push(finding);
          // A refresh failure belongs to sign-in or target verification, even if it occurs between SKUs.
          if (path !== 'basePrices' || !isSkuLocalPriceRefusal(finding.code)) break;
        }
      }
      if (mode !== '--reprice' || refusals.length) {
        for (const { code } of changes)
          refusals.push(catalogueApplyRefusal({ path: 'basePrices', subject: code, code: positivePrice(code)
            ? 'starter_catalogue_reprice_required' : 'starter_catalogue_derived_price_zero' }).finding);
      }
      return changes;
    }
    async function reprice(changes, active) {
      if (!changes.length) { process.stderr.write('No price changes.\n'); return; }
      const proposal = { product: presentation.title, productId, currency, changes };
      if (await ask(`Change live base prices.\n${safePrompt(JSON.stringify(proposal))}\nSubscription figures are estimates under the policy effective now. Approval covers the base amounts only.\nType approve: `) !== 'approve')
        deny('OPENLUP_E_CATALOGUE_CONFIRMATION_INVALID');
      for (const { code, skuId, from: expected, to: { unitPriceMinor } } of changes) {
        path = 'basePrices';
        const result = await publish({ action: 'price-apply', variantId: skuId, priceListId,
          policyRevisionId: policy.revisionId, unitPriceMinor, expected },
          hash(['reprice', actorId, priceListId, skuId, unitPriceMinor, expected]), code);
        const { current, previous } = result.receipt;
        const item = { skuId, entryId: current.entryId, unitPriceMinor: current.unitPriceMinor, currency: result.currency,
          previous: { entryId: previous.entryId, unitPriceMinor: previous.unitPriceMinor } };
        record('price.reprice', result.outcome, 2, active, [item]);
        let figure, reason, issues;
        try {
          const priceSetup = await pricePreview(skuId, code);
          if (priceSetup.currentCount === 1 && priceSetup.current?.entryId === item.entryId
            && priceSetup.current.unitPriceMinor === item.unitPriceMinor)
            figure = subscriptionFigure(priceSetup.subscription);
        } catch (error) {
          const finding = refusalFinding(error);
          reason = error?.hostCode ?? finding.code;
          issues = finding.issues;
        }
        if (!figure) deny('starter_catalogue_reprice_readback_unverified',
          { path: 'basePrices', subject: code, reason, issues });
        Object.assign(item, figure);
      }
    }
    async function requireHead(expected) {
      const current = await publish({ action: 'current', productId });
      if (!same(current.head ?? null, expected)) deny('head_conflict', { path: 'expectedHead' });
    }
    async function verifyPublished(active) {
      if (!mode) activity = 'read-only verification';
      const changes = await reviewPublishedPrices(active);
      if (mode === '--reprice' && !refusals.length) await reprice(changes, active);
      return report();
    }
    const verifyIssuer = mode === '--copy' || mode === '--prepare-only';
    const releaseReceipt = await lookup(first, verifyIssuer);
    const released = releaseReceipt?.head ?? null;
    const activationStep = released && mode !== '--prepare-only' ? makeStage('activation', activation, released) : null;
    const active = activationStep ? (await lookup(activationStep, verifyIssuer))?.head ?? null : null;
    if (mode === '--reprice' && !active) deny('starter_catalogue_copy_requires_published');
    if (active && !verifyIssuer) return await verifyPublished(active);
    if (mode === '--copy') {
      if (!active) deny('starter_catalogue_copy_requires_published');
      const { record: saved } = await drafts({ action: 'get', draftId, revision: 2 });
      verifyDraft(saved, activationStep);
      const payload = saved.payload;
      if (same(payload.product.sharedContent.presentation, copyPresentation)) deny('starter_catalogue_copy_unchanged', { path: 'copyPresentation' });
      Object.assign(payload.product.sharedContent, { catalogAction: 'revise', presentation: copyPresentation });
      payload.publication.operations = [{ op: 'set_product_presentation', productSlug: payload.product.slug, presentation: copyPresentation }];
      await bindMedia(payload, copy.media, 'copyPresentation.mediaRef');
      const third = makeStage('copy', { payload, digest: hash(payload) }, active);
      const copied = (await lookup(third))?.head ?? null;
      await requireHead(copied ?? active);
      await reviewPublishedPrices(active);
      if (!refusals.length) await runStage(third, copied);
    } else {
      requirePositivePrices();
      if (releaseReceipt) { path = 'release.publish'; requireIssuer(releaseReceipt); }
      if (!released) await requireHead(null);
      const head = await runStage(first, released, mode === '--prepare-only');
      if (mode === '--prepare-only') return report();
      const second = activationStep ?? makeStage('activation', activation, head);
      if (!activationStep) {
        const concurrent = await lookup(second, false);
        if (concurrent) return await verifyPublished(concurrent.head);
      }
      path = 'activation.publish';
      await requireHead(head);
      for (const sku of skus) await preview(sku);
      for (const { id: variantId, code } of skus) {
        path = 'basePrices';
        const unitPriceMinor = basePrices[code];
        const result = await publish({ action: 'price-apply', variantId, priceListId, policyRevisionId: policy.revisionId, unitPriceMinor },
          hash(['initial-base', priceListId, variantId, unitPriceMinor, null]), code);
        const entry = result.receipt?.current;
        if (result.currency !== currency || typeof entry?.entryId !== 'string' || entry.unitPriceMinor !== unitPriceMinor)
          deny('expected_state_mismatch', { subject: code });
        const item = { skuId: variantId, entryId: entry.entryId, unitPriceMinor, currency };
        record('price.apply', result.outcome, 1, head, [...prices, item]);
        if (!same(entry, await preview({ id: variantId, code }))) deny('expected_state_mismatch', { subject: code });
        prices.push(item);
      }
      await runStage(second, null);
    }
    return report();
  } catch (error) {
    if (error?.finding) return report(error.finding);
    if (error?.code === 'release_draft_invalid') {
      const [observed, cause, fix, recheck] = error.message.split('\n').map(line => line.slice(line.indexOf(': ') + 2));
      return report({ code: error.code, path: error.path, observed, cause, fix, recheck });
    }
    return report(refusalFinding(error));
  } finally { terminal?.close(); }
}

/**
 * `./lifecycle origin`: the starter version this store was extracted from, read from the record extraction wrote.
 * Only the output fields are printed, so the output does not grow when the record does.
 */
async function starterOrigin(directory = root) {
  const path = '.starter-origin.json', file = resolve(directory, path);
  const refuse = (code, observed) => refusal(code, path, observed, starterRefusals[code].cause, starterRefusals[code].fix, starterRefusals[code].recheck);
  let text;
  try {
    // A directory or another special entry is not read, so a FIFO cannot block the command.
    if ((await stat(file)).isFile()) text = await readFile(file, 'utf8');
  } catch (error) {
    // Only a path with no entry at all is absent; a dangling link or any other entry that cannot be read refuses.
    if (error?.code === 'ENOENT' && !await lstat(file).then(() => true, () => false))
      throw refuse('starter_origin_missing', `${path} is absent from the store root.`);
    throw refuse('starter_origin_unreadable', `${path} exists but cannot be read as a file (${error?.code ?? 'unknown error'}).`);
  }
  if (text === undefined) throw refuse('starter_origin_unreadable', `${path} exists but is not a regular file.`);
  let record;
  try { record = JSON.parse(text); } catch { throw refuse('starter_origin_invalid', `${path} is not valid JSON.`); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw refuse('starter_origin_invalid', `${path} is not a JSON object.`);
  const { schemaVersion, setVersion, sourceRevision } = record;
  if (schemaVersion !== 1 && schemaVersion !== 2)
    throw refuse('starter_origin_unsupported', `${path} has schemaVersion ${String(JSON.stringify(schemaVersion) ?? 'absent').slice(0, 40)}; this command reads 1 or 2.`);
  // Schema 2 names the extraction mode; schema 1, written for a local candidate, names its kind.
  const mode = schemaVersion === 2 ? record.mode : record.kind;
  const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/u.test(value);
  const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
  const wrong = schemaVersion === 2
    ? (!['released', 'reconstructed', 'candidate'].includes(mode) && 'mode') || (!version(setVersion) && 'setVersion')
      || (!revision(sourceRevision) && 'sourceRevision')
    : (!(typeof mode === 'string' && mode) && 'kind') || (setVersion !== null && !version(setVersion) && 'setVersion')
      || (sourceRevision !== null && !revision(sourceRevision) && 'sourceRevision');
  if (wrong) throw refuse('starter_origin_invalid', `${path} schemaVersion ${schemaVersion} has an invalid ${wrong} field.`);
  return { schemaVersion: 1, starterVersion: setVersion, mode, sourceRevision, record: path };
}

/** Prints a kit refusal's code and four parts on stderr. */
function writeProofRefusal(error, write = output => process.stderr.write(output)) {
  if (typeof error?.observed !== 'string') throw error;
  write(`${error.code}\nPath: ${error.path ?? 'owned/storefront-proof.json'}\nObserved: ${error.observed}\nCause: ${error.causeText}\nFix: ${error.fix}\nRecheck: ${error.recheck}\n`);
}

async function writeProofError(error, tier, jsonMode, exitCode = 2) {
  if (!jsonMode) {
    writeProofRefusal(error);
    process.exitCode = exitCode;
    return;
  }
  const finding = typeof error?.observed === 'string'
    ? { code: error.code, path: error.path ?? 'owned/storefront-proof.json', observed: error.observed, cause: error.causeText ?? error.cause ?? '', fix: error.fix, recheck: error.recheck }
    : commandRefusal(error, '/proof', true);
  await emit({
    formatVersion: 1, tier, exitCode, passed: null,
    proof: { buildDigest: null, configDigest: null, origin: null, mode: 'local', version: null, time: null, scope: null },
    scenarios: [], notApplicable: [], findings: [finding],
    nextAction: { type: 'run', code: finding.code, observed: finding.observed, cause: finding.cause, command: finding.recheck, recheck: finding.recheck },
  });
}

function fixtureProofRefusal(code, observed, causeText, fix, recheck = fix) {
  return { code, path: 'argv', observed, causeText, fix, recheck };
}

function proofRunTag() {
  const requested = env.OPENLUP_STOREFRONT_UPGRADE_RUN;
  return requested && /^[a-f0-9-]{36}$/u.test(requested) ? requested : randomUUID();
}

async function completeStorefrontProof(directory, tag, reports, playwrightExit = 0) {
  if (playwrightExit !== 0 && reports.some(report => report.verdictFiles.length)) {
    const failedDir = resolve(root, directory);
    await mkdir(failedDir, { recursive: true, mode: 0o700 });
    await writeFile(resolve(failedDir, `run-${tag}.failed.json`),
      JSON.stringify({ tag, playwrightExit, code: 'starter_storefront_browser_failed' }) + '\n', { mode: 0o600 });
  }
  if (reports.some(report => report.exitCode)) return 1;
  if (env.OPENLUP_STOREFRONT_UPGRADE_RUN === tag && reports.every(report => report.verdictFiles.length)) {
    const files = reports.flatMap(report => report.verdictFiles);
    await writeFile(resolve(root, directory, `judged-${tag}.json`), JSON.stringify(files), { flag: 'wx', mode: 0o600 });
  }
  return 0;
}

function parseTargetOrigin(value, createRefusal, { allowLocal = env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET === '1' } = {}) {
  const parsed = parseTargetOriginUrl(value, { allowLocal });
  if (!parsed.ok) {
    if (parsed.reason === 'local_or_private') {
      throw createRefusal('starter_proof_target_url_private', `The target URL ${JSON.stringify(String(value).slice(0, 80))} points to a local or private host.`);
    }
    throw createRefusal('starter_proof_target_url_invalid', `The target URL ${JSON.stringify(String(value).slice(0, 80))} is not a canonical HTTP or HTTPS origin.`);
  }
  return parsed.origin;
}

function parseFixtureProofArgs(argv) {
  let scenario, width, targetUrl, allowLocalTarget = false, jsonMode = false;
  for (let index = 0; index < argv.length;) {
    const flag = argv[index];
    if (flag === '--allow-local-target') {
      if (allowLocalTarget) return null;
      allowLocalTarget = true;
      index += 1;
      continue;
    }
    if (flag === '--json') {
      if (jsonMode) return null;
      jsonMode = true;
      index += 1;
      continue;
    }
    const value = argv[index + 1];
    if (!['--scenario', '--width', '--target-url'].includes(flag) || !value || value.startsWith('--')) return null;
    if (flag === '--scenario') {
      if (scenario !== undefined) return null;
      scenario = value;
    } else if (flag === '--width') {
      if (width !== undefined || !/^[1-9][0-9]*$/u.test(value)) return null;
      width = value;
    } else if (targetUrl !== undefined) {
      return null;
    } else {
      targetUrl = value;
    }
    index += 2;
  }
  if (width !== undefined && scenario === undefined) return null;
  if (allowLocalTarget && targetUrl === undefined) return null;
  return { scenario, width, targetUrl, allowLocalTarget, json: jsonMode };
}

async function runPublishGate({ targetUrl, proofFile, verdictDirectory, verdictFiles, identity, configuration, tier, scenarioId, widths, notApplicable, purchaseModes, output = process.stdout }) {
  const { evaluateStorefrontPublishGate, storefrontFlows, storefrontScenarioResult } = await import('@openlup/platform/lifecycle');
  const verdicts = await Promise.all(verdictFiles.map(async file =>
    JSON.parse(await readFile(resolve(root, verdictDirectory, file), 'utf8'))));
  const { publishGateFlows } = await import('./browser/storefront-proof-kit.ts');
  const flows = publishGateFlows(storefrontFlows, tier, notApplicable, scenarioId);
  if (flows.length === 0 && scenarioId) {
    const result = storefrontScenarioResult(scenarioId, tier);
    if (!result) throw refusal('starter_publish_gate_refused', scenarioId, 'The installed registry has no expectation for this scenario.',
      'A filtered proof needs an independent expectation.', 'Check the scenario and tier in the installed registry.',
      'Run the proof for a registered scenario.');
    flows.push({
      id: `scenario_${scenarioId}`,
      supported: true,
      operations: [],
      channels: [{ id: 'browser_ui', ...(widths?.length ? { widths } : {}) }],
      tiers: [{ id: tier, ...(widths?.length ? { widths } : {}), scenarios: [{ id: scenarioId, result }] }],
    });
  }
  const report = evaluateStorefrontPublishGate({
    verdicts,
    expectedBuild: identity.build,
    configuration,
    ...(purchaseModes ? { purchaseModes } : {}),
    tiers: [tier],
    flows,
    ...(widths?.length ? { widths: { [tier]: widths } } : {}),
  });
  if (!report.ok) {
    const first = report.findings[0];
    throw refusal('starter_publish_gate_refused', first?.scenario ?? tier,
      first?.observed ?? 'External storefront publish gate refused the build.',
      first?.cause ?? starterGuidance('starter_publish_gate_refused').cause,
      first?.fix ?? starterGuidance('starter_publish_gate_refused').fix,
      first?.recheck ?? starterGuidance('starter_publish_gate_refused').recheck);
  }
  if (proofFile.host?.requiredOperations !== undefined) {
    const { checkRequiredStoreOperations } = await import('./browser/storefront-proof-kit.ts');
    const finding = await checkRequiredStoreOperations(proofFile.host.requiredOperations, { targetUrl, tier, clients: identity.build.clients });
    if (finding) throw refusal('starter_publish_gate_refused', finding.file, finding.observed, finding.cause, finding.fix, finding.recheck);
  }
  output.write(`Publish gate (${tier}): admitted (${configuration})\n`);
}

async function storefrontProofFixture(argv) {
  const command = 'Run `npm run proof:fixture`.';
  const tier = 'fixture_preview';
  const jsonMode = argv.includes('--json');
  const progressOut = jsonMode ? process.stderr : process.stdout;
  const runPhase = (name, executable, args, environment = env) => {
    const start = performance.now();
    const result = spawnSync(executable, args, { cwd: root, env: environment, stdio: jsonMode ? ['inherit', 2, 'inherit'] : 'inherit' });
    progressOut.write(`storefront proof phase ${name}: ${Math.round(performance.now() - start)} ms\n`);
    return result.status ?? 1;
  };
  let kit, scenarios, proof, liveStock, widths, targetUrl;
  const parsedArgs = parseFixtureProofArgs(argv);
  const scenario = parsedArgs?.scenario;
  const width = parsedArgs?.width;
  try {
    if (!['darwin', 'linux'].includes(process.platform))
      throw fixtureProofRefusal('starter_fixture_proof_platform_unsupported', `The fixture proof received platform ${process.platform}.`,
        'The starter fixture proof supports macOS and Linux.', 'Use a macOS or Linux store checkout.', command);
    if (!parsedArgs)
      throw fixtureProofRefusal('starter_argument_unknown', 'The fixture proof received invalid options.',
        'The inner loop selects one catalogue scenario, one proof width, or an external --target-url.', 'Use `npm run proof:fixture -- [--scenario <id> [--width <pixels>]] [--target-url <url>]`.', command);
    if (parsedArgs.targetUrl !== undefined) {
      const allowLocal = parsedArgs.allowLocalTarget || env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET === '1';
      targetUrl = parseTargetOrigin(parsedArgs.targetUrl, (code, observed) =>
        fixtureProofRefusal(code, observed, starterGuidance(code).cause, starterGuidance(code).fix, starterGuidance(code).recheck), { allowLocal });
      env.OPENLUP_STOREFRONT_TARGET_URL = targetUrl;
      if (allowLocal) env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET = '1';
      const { installExternalGateImportGuard } = await import('./browser/external-gate-guard.ts');
      installExternalGateImportGuard(root, true);
    }
    kit = await import('./browser/storefront-proof-kit.ts');
    ({ storefrontScenarios: scenarios } = await import('@openlup/platform/storefront/testing'));
    if (scenario) {
      scenarios = scenarios.filter(value => value.id === scenario);
      if (!scenarios.length) throw fixtureProofRefusal('starter_storefront_scenario_unknown', 'The scenario id is absent from the installed catalogue.',
        'The fixture proof uses the installed storefront scenario catalogue.', 'Choose a scenario available in the installed storefront testing entry.', command);
    }
    ({ proof, liveStock } = await readLocalProofWithLiveStock(kit, tier, targetUrl));
    widths = kit.storefrontProofWidths(tier, proof.proofFile.widths);
    if (width !== undefined) {
      if (!widths.includes(Number(width))) throw fixtureProofRefusal('starter_fixture_proof_width_unknown', 'The width is absent from the fixture proof.',
        'The fixture proof uses 320 pixels and the widths declared in the owned proof file.', `Choose one of ${widths.join(', ')} pixels.`, command);
      widths = [Number(width)];
    }
  } catch (error) {
    await writeProofError(error, tier, jsonMode, 2);
    return;
  }
  const childEnv = {
    ...env,
    OPENLUP_STOREFRONT_FIXTURE_ONLY: '1',
    OPENLUP_STOREFRONT_PROOF_RUN: proofRunTag(),
    ...(liveStock ? { OPENLUP_STOREFRONT_LIVE_STOCK: JSON.stringify(liveStock) } : {}),
    ...(targetUrl ? { OPENLUP_STOREFRONT_TARGET_URL: targetUrl, ...(parsedArgs.allowLocalTarget ? { OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET: '1' } : {}) } : {}),
  };
  if (!liveStock) delete childEnv.OPENLUP_STOREFRONT_LIVE_STOCK;
  const tag = childEnv.OPENLUP_STOREFRONT_PROOF_RUN;
  let identity;
  if (targetUrl) {
    try {
      identity = await kit.storefrontBuildIdentity(root, proof, undefined, tier);
    } catch (error) {
      await writeProofError(error, tier, jsonMode, 2);
      return;
    }
  } else {
    const { fixtureBuildInputDigest, fixtureBuildOutputsPresent } = await import('./host/client-builds.ts');
    const stampDir = resolve(root, '.context');
    const stampFile = join(stampDir, 'fixture-build-stamp.json');
    const buildDigest = fixtureBuildInputDigest(root, proof.proofFile);
    let cachedBuild = false;
    if (scenario && fixtureBuildOutputsPresent(root, proof.proofFile)) {
      try {
        const prior = JSON.parse(await readFile(stampFile, 'utf8'));
        cachedBuild = prior?.digest === buildDigest;
      } catch { cachedBuild = false; }
    }
    if (cachedBuild) {
      for (const phase of ['typecheck', 'build', 'build:fixture']) progressOut.write(`storefront proof phase ${phase}: 0 ms\n`);
    } else {
      for (const phase of ['typecheck', 'build', 'build:fixture']) {
        process.exitCode = runPhase(phase, 'npm', ['run', phase]);
        if (process.exitCode !== 0) {
          if (jsonMode) await writeProofError(refusal('starter_database_browser_command_failed', phase, `Fixture proof phase ${phase} exited with status ${process.exitCode}.`, 'The fixture client must typecheck and build before running browser proofs.', `Check the ${phase} output on stderr and fix the error.`, command), tier, true, 1);
          return;
        }
      }
      await mkdir(stampDir, { recursive: true });
      await writeFile(stampFile, `${JSON.stringify({ digest: buildDigest })}\n`);
    }
  }
  const select = scenario ? ['--workers', '1', ...storefrontProofPlaywrightArguments(scenario, moduleDir, width ?? '[0-9]+')] : [];
  const reporters = env.PLAYWRIGHT_JSON_OUTPUT_FILE ? ['--reporter', 'dot,json'] : [];
  const profiles = proof.proofFile.configurations;
  const projects = profiles.flatMap(id => ['--project', profiles.length === 1 ? tier : `${tier}-${id}`]);
  const playwrightConfig = managedPrefix ? ['--config', `${managedPrefix}playwright.config.ts`] : [];
  const playwrightExit = runPhase('browser', process.execPath, ['node_modules/@playwright/test/cli.js', 'test', ...playwrightConfig, ...projects,
    '--output', `.context/storefront-verdicts/browser-${tag}`, ...reporters, ...select], childEnv);
  const started = performance.now();
  try {
    const reports = await Promise.all(proof.proofFile.configurations.map(configuration => kit.storefrontProofReport(root, tag, {
      proof: { ...proof, configuration }, ...(identity ? { identity } : {}), scenarios, playwrightExit, widths, tier,
      ...(liveStock && configuration === proof.configuration ? { liveStock } : {}),
    })));
    progressOut.write(`storefront proof phase verdict: ${Math.round(performance.now() - started)} ms\n`);
    process.exitCode = await completeStorefrontProof(kit.verdictDirectory, tag, reports, playwrightExit);
    if (targetUrl && process.exitCode === 0) {
      await runPublishGate({
        targetUrl, proofFile: proof.proofFile,
        verdictDirectory: kit.verdictDirectory,
        verdictFiles: reports.flatMap(report => report.verdictFiles),
        notApplicable: reports.flatMap(report => report.notApplicable),
        purchaseModes: kit.proofPurchaseModes(proof),
        identity,
        configuration: proof.configuration,
        tier,
        scenarioId: scenario,
        widths,
        output: progressOut,
      });
    }
    if (jsonMode) process.stdout.write(kit.formatStorefrontProofJson(reports, { tier, playwrightExit }) + '\n');
    else process.stdout.write(`${reports.map(report => report.text).join('\n')}\n`);
  } catch (error) {
    if (!jsonMode) process.stdout.write(`storefront proof: Playwright exited with status ${playwrightExit}.\n`);
    await writeProofError(error, tier, jsonMode, error.code === 'starter_publish_gate_refused' ? 1 : 2);
  }
}

function proofOptions(argv, usage, flags, booleanFlags = []) {
  const options = {};
  for (let index = 0; index < argv.length;) {
    const flag = argv[index];
    if (booleanFlags.includes(flag)) {
      if (Object.hasOwn(options, flag))
        throw refusal('starter_argument_unknown', 'argv', 'An option is unsupported, repeated or missing its value.',
          'Each supported option may appear at most once.', `Use ${usage}.`, 'Run the corrected command again.');
      options[flag] = true;
      index += 1;
      continue;
    }
    const value = argv[index + 1];
    if (!flags.includes(flag) || Object.hasOwn(options, flag) || !value || value.startsWith('--'))
      throw refusal('starter_argument_unknown', 'argv', 'An option is unsupported, repeated or missing its value.',
        'Each supported option takes one value.', `Use ${usage}.`, 'Run the corrected command again.');
    options[flag] = value;
    index += 2;
  }
  return options;
}

function proofDatabaseRefusal(code, observed) {
  const { cause, fix, recheck } = starterGuidance(code);
  return refusal(code, '--database-url', observed, cause, fix, recheck);
}

function proofDatabaseUrl(value) {
  try {
    const url = new URL(value);
    if (['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname && decodeURIComponent(url.username)
      && url.pathname.length > 1 && !url.hash && !url.searchParams.has('options') && !url.searchParams.has('user')) {
      decodeURI(url.pathname);
      decodeURIComponent(url.password);
      return url;
    }
  } catch { /* The diagnostic never includes the connection string. */ }
  throw proofDatabaseRefusal('starter_proof_database_url_invalid', 'The database URL is missing or invalid.');
}

async function emptyProofDatabase(connection) {
  const { rows: [target] } = await connection.query(`SELECT pg_catalog.current_database() AS database,
    NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'f', 'm', 'v', 'S') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND pg_catalog.left(n.nspname, 8) <> 'pg_toast') AS empty`);
  if (!target.empty) throw proofDatabaseRefusal('starter_proof_database_occupied', 'The database already contains user relations.');
  return target.database;
}

async function markDisposable(argv) {
  let connection;
  try {
    const options = proofOptions(argv, markDisposableUsage, ['--database-url']);
    const url = proofDatabaseUrl(options['--database-url']);
    const { default: pg } = await import('pg');
    const { demonstrationMarker, storeMarker } = await import('./host/demonstration-marker.ts');
    const { storeMode } = await import('./shared/config.ts');
    const { selectConfiguration } = await import('./owned/store.config.ts');
    const config = selectConfiguration();
    connection = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
    await connection.connect();
    const database = await emptyProofDatabase(connection);
    await connection.query(`COMMENT ON DATABASE ${pg.escapeIdentifier(database)} IS ${pg.escapeLiteral(storeMode(config).mode === 'demo' ? storeMarker(config) : demonstrationMarker)}`);
    process.stdout.write('Disposable database marked.\n');
  } catch (error) {
    writeProofRefusal(error.observed ? error : proofDatabaseRefusal('starter_proof_database_mark_failed',
      'The command could not read or mark the database.'));
    process.exitCode = 2;
  } finally { await connection?.end(); }
}

/** Install the configurations named by the storefront proof. */
async function storefrontProofPostgres(argv) {
  const tier = 'postgres_sandbox';
  const jsonMode = argv.includes('--json');
  const progressOut = jsonMode ? process.stderr : process.stdout;
  let options;
  let targetUrl;
  try {
    options = proofOptions(argv, proofUsage, ['--scenario', '--database-url', '--static-root', '--target-url'], ['--allow-local-target', '--checkout', '--json']);
    if (options['--checkout'] && (options['--target-url'] || options['--static-root'] || options['--database-url'])) {
      throw refusal('starter_argument_unknown', '--checkout', 'Checkout evidence needs the local disposable sandbox.',
        'The checkout test runs controlled changes on a fresh starter database.', 'Omit target, static root and database overrides.',
        'Run npm run proof:postgres -- --checkout.');
    }
    if (options['--allow-local-target'] && options['--target-url'] === undefined) {
      throw refusal('starter_argument_unknown', '--allow-local-target', 'Option `--allow-local-target` requires `--target-url`.',
        'Local target opt-in applies only to external `--target-url` proofs.', `Use ${proofUsage}.`, 'Run the corrected command again.');
    }
    if (options['--target-url'] !== undefined) {
      const targetRefusal = (code, observed) =>
        refusal(code, '--target-url', observed, starterGuidance(code).cause, starterGuidance(code).fix, starterGuidance(code).recheck);
      parseTargetOrigin(options['--target-url'], targetRefusal, { allowLocal: true });
      if (!options['--database-url']) throw proofDatabaseRefusal('starter_proof_database_url_invalid', 'Supply --database-url with --target-url for package-owned observation.');
      const allowLocal = Boolean(options['--allow-local-target'] || env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET === '1');
      targetUrl = parseTargetOrigin(options['--target-url'], targetRefusal, { allowLocal });
      if (options['--static-root']) throw refusal('starter_argument_unknown', '--static-root', 'Cannot combine --static-root with --target-url.',
        'An external storefront proof inspects built outputs from the workspace and hits the live target URL.', `Use ${proofUsage}.`, 'Run the corrected command again.');
      env.OPENLUP_STOREFRONT_TARGET_URL = targetUrl;
      if (allowLocal) env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET = '1';
      const { installExternalGateImportGuard } = await import('./browser/external-gate-guard.ts');
      installExternalGateImportGuard(root, true);
    }
  } catch (error) {
    await writeProofError(error, tier, jsonMode, 2);
    return;
  }
  const kit = await import('./browser/storefront-proof-kit.ts');
  const { createPageHandle, storefrontScenarios } = await import('@openlup/platform/storefront/testing');
  let scenarios = storefrontScenarios;
  let proof, liveStock, scenarioId, databaseUrl, staticRoot, identity;
  try {
    scenarioId = options['--scenario'];
    if (scenarioId) {
      scenarios = storefrontScenarios.filter(scenario => scenario.id === scenarioId);
      if (scenarios.length === 0) {
        throw Object.assign(new Error('starter_storefront_scenario_unknown'), { code: 'starter_storefront_scenario_unknown', path: '--scenario',
          observed: 'The installed scenario catalogue does not contain the requested id.',
          causeText: 'The proof runs scenarios of the installed @openlup/platform catalogue by their ids.',
          fix: `Name one of ${storefrontScenarios.map(scenario => scenario.id).join(', ')}, or leave --scenario out.`,
          recheck: 'Run `npm run proof:postgres` again.' });
      }
    }
    ({ proof, liveStock } = await readLocalProofWithLiveStock(kit, tier, targetUrl));
    if (options['--database-url'] && proof.proofFile.configurations.length > 1)
      throw proofDatabaseRefusal('starter_proof_database_configuration_count', 'A supplied disposable database can prove one configuration per run.');
    if (options['--database-url']) {
      // An external proof reads the target's configuration and never imports the owned files.
      const configurations = await kit.loadProofConfigurations(root, targetUrl);
      const { assertDemoConfiguration } = await import('./host/demonstration-marker.ts');
      for (const id of proof.proofFile.configurations) assertDemoConfiguration(configurations[id], ...(targetUrl
        ? [`The configuration \`${id}\` is a \`test_store\`, and --target-url names an external store.`, 'Proof of an external test store is not available in this version. Run `./lifecycle proof postgres` without --target-url and --database-url.']
        : [`The configuration \`${id}\` is a \`test_store\`, and --database-url accepts a \`demo\` only.`, 'Run `./lifecycle proof postgres` without --database-url.']));
      databaseUrl = proofDatabaseUrl(options['--database-url']);
    }
    if (options['--static-root']) {
      staticRoot = resolve(root, options['--static-root']);
      await kit.storefrontBuildIdentity(root, proof, staticRoot);
    } else if (targetUrl) {
      identity = await kit.storefrontBuildIdentity(root, proof, undefined, tier);
    }
  } catch (error) {
    await writeProofError(error, tier, jsonMode, 2);
    return;
  }
  const version = JSON.parse(await readFile(resolve(root, 'node_modules/@openlup/platform/package.json'), 'utf8')).version;
  try { kit.assertRunnerIsolates(createPageHandle({}), version); } catch (error) {
    await writeProofError(error, tier, jsonMode, 1);
    return;
  }
  const tag = proofRunTag();
  const phases = { build: 0, install: 0, migrate: 0, seed: 0, run: 0 };
  let playwrightExit;
  if (targetUrl) {
    await mkdir(resolve(root, '.context'), { recursive: true });
    const urlDir = await mkdtemp(resolve(root, '.context', 'external-pg-'));
    const ownerUrlFile = join(urlDir, 'owner-url');
    try {
      await writeFile(ownerUrlFile, databaseUrl.href + '\n', { mode: 0o600, flag: 'wx' });
      const result = spawnSync('npx', ['--no', '--', 'playwright', 'test', '--config', `${managedPrefix}playwright.database.config.ts`,
        '--workers', '1', ...storefrontProofPlaywrightArguments(scenarioId)], {
        cwd: root,
        stdio: jsonMode ? ['inherit', 2, 'inherit'] : 'inherit',
        env: {
          ...env,
          OPENLUP_STOREFRONT_PROOF_RUN: tag,
          OPENLUP_STOREFRONT_TARGET_URL: targetUrl,
          ...(options['--allow-local-target'] ? { OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET: '1' } : {}),
          OPENLUP_STOREFRONT_OWNER_URL_FILE: ownerUrlFile,
        },
      });
      if (result.error) throw result.error;
      playwrightExit = result.status ?? 1;
    } finally {
      await rm(urlDir, { recursive: true, force: true });
    }
  } else {
    try {
      const selection = storefrontProofPlaywrightArguments(scenarioId);
      if (options['--checkout'] && scenarioId === undefined) selection.push(storefrontProofFiles(moduleDir).expectations.source);
      playwrightExit = await databaseBrowserRecipe(selection, false,
        { configurations: proof.proofFile.configurations, environment: { OPENLUP_STOREFRONT_PROOF_RUN: tag,
          OPENLUP_STOREFRONT_PURCHASE_EVIDENCE: options['--checkout'] ? '1' : '0',
          OPENLUP_STOREFRONT_LIVE_STOCK: liveStock ? JSON.stringify(liveStock) : '' },
          ...(liveStock ? { liveStock: { [proof.configuration]: liveStock } } : {}),
          databaseUrl, staticRoot, phases, returnTestExit: true, quietStdout: jsonMode });
    } catch (error) {
      if (!databaseUrl && !error.observed && !jsonMode) throw error;
      await writeProofError(error.observed ? error : proofDatabaseRefusal('starter_proof_database_failed',
        'The supplied database proof stopped before it could report a verdict.'), tier, jsonMode, error.observed ? 2 : 1);
      return;
    }
  }
  const reports = await Promise.all(proof.proofFile.configurations.map(configuration => kit.storefrontProofReport(root, tag, {
    proof: { ...proof, configuration }, ...(identity ? { identity } : {}), staticRoot, scenarios, playwrightExit, checkout: options['--checkout'] === true, suppliedClient: Boolean(staticRoot),
    ...(liveStock && configuration === proof.configuration ? { liveStock } : {}),
  })));
  progressOut.write(Object.entries(phases).map(([name, ms]) => `storefront proof phase ${name}: ${ms} ms\n`).join(''));
  process.exitCode = await completeStorefrontProof(kit.verdictDirectory, tag, reports, playwrightExit);
  if (targetUrl && process.exitCode === 0) {
    try {
      await runPublishGate({
        targetUrl, proofFile: proof.proofFile,
        verdictDirectory: kit.verdictDirectory,
        verdictFiles: reports.flatMap(report => report.verdictFiles),
        notApplicable: reports.flatMap(report => report.notApplicable),
        purchaseModes: kit.proofPurchaseModes(proof),
        identity,
        configuration: proof.configuration,
        tier,
        scenarioId,
        widths: proof.proofFile.widths,
        output: progressOut,
      });
    } catch (error) {
      await writeProofError(error, tier, jsonMode, 1);
      return;
    }
  }
  if (jsonMode) process.stdout.write(kit.formatStorefrontProofJson(reports, { tier, playwrightExit, checkout: options['--checkout'] === true }) + '\n');
  else process.stdout.write(`${reports.map(report => report.text).join('\n')}\n`);
}

/**
 * Disposable installed-PostgreSQL recipe; never a production or customer database. Without selection flags it runs
 * every browser group; the storefront proof group reads the proof file and installs only its configuration, and a
 * proof-file refusal stops that group alone. With flags it installs every configuration and never reads the file.
 */
async function databaseBrowserRecipe(argv, prepareCatalogueTemplate = true, options = {}) {
  const { readClientUnit } = await import('./client-unit.mjs');
  const unit = readClientUnit(root);
  if (unit && !options.configurations) {
    const proof = await (await import('./browser/storefront-proof-kit.ts')).readStorefrontProof(root);
    options = { ...options, configurations: proof.proofFile.configurations };
    if (argv.length === 0) {
      argv = storefrontProofPlaywrightArguments();
      prepareCatalogueTemplate = false;
    }
  }
  if (!options.returnTestExit) {
    const { configurations } = await import('./owned/store.config.ts');
    const { assertDemoConfiguration } = await import('./host/demonstration-marker.ts');
    try {
      for (const config of Object.values(configurations)) {
        if (!options.configurations || options.configurations.includes(config.id)) assertDemoConfiguration(config,
          `The browser journeys would install \`${config.id}\`, which is a \`test_store\`.`, 'The browser journeys use demo data. Run `./lifecycle proof postgres` for a test store.');
      }
    } catch (error) { writeProofRefusal(error); process.exitCode = 2; return; }
  }
  if (argv.length === 0) {
    let refused = false;
    for (const [index, selection] of browserJourneyGroups.entries()) {
      let selected;
      if (index === storefrontProofGroupIndex) {
        try { selected = browserGroupConfigurations(index, (await (await import('./browser/storefront-proof-kit.ts')).readStorefrontProof(root)).configuration, []); }
        catch (error) { writeProofRefusal(error); refused = true; continue; }
      }
      await databaseBrowserRecipe(selection, browserGroupNeedsCatalogueTemplate(index), selected ? { configurations: selected } : {});
    }
    if (refused) process.exitCode = 2;
    return;
  }
  const phases = options.phases ?? {};
  let phase, phaseStarted;
  const enter = next => {
    if (phase) phases[phase] = (phases[phase] ?? 0) + Math.round(performance.now() - phaseStarted);
    phase = next; phaseStarted = performance.now();
  };
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { randomBytes, randomUUID } = await import('node:crypto');
  const { createServer } = await import('node:net');
  const { hostname } = await import('node:os');
  const { default: pg } = await import('pg');
  const { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } = await import('@openlup/platform/migrations');
  const { configurations } = await import('./owned/store.config.ts');
  const { market } = await import('./owned/market.config.ts');
  const { applyDemoSeed, installDemonstrationAlignment, installManualFulfillmentPort, provisionDemonstrationPublicationPassword, scramVerifier } = await import('./installation/install.ts');
  const { demonstrationMarkerQuery, storeMarker } = await import('./host/demonstration-marker.ts');
  const { readStarterCatalogueRules } = await import('./host/editor-catalogue.ts');
  const application = root;
  const directory = resolve(application, '.context/care-browser');
  const upgrade = options.databaseUrl ? undefined : await readFile(resolve(directory, 'upgrade.json'), 'utf8')
    .then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; });
  const previous = upgrade && createRequire(resolve(upgrade.predecessor, 'package.json'));
  const previousMigrations = previous && await import(pathToFileURL(previous.resolve('@openlup/platform/migrations')).href);
  const previousSubscriptions = previous && await import(pathToFileURL(previous.resolve('@openlup/platform/subscriptions')).href);
  const containers = [], hosts = [], pools = new Set();
  let externalState;
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const delay = (ms) => new Promise(done => setTimeout(done, ms));
  async function child(command, args, environment) {
    const process = spawn(command, args, { cwd: application, stdio: options.quietStdout ? ['inherit', 2, 'inherit'] : 'inherit', ...(environment ? { env: { ...env, ...environment } } : {}) });
    const [code] = await once(process, 'exit');
    if (code !== 0)
      throw Object.assign(new Error('starter_database_browser_command_failed'), { exitCode: code ?? 1 });
  }
  async function seedLegacyCancel(owner, runtime, terms) {
    const email = `legacy-${randomUUID()}@example.test`;
    const actorId = randomUUID(), clientId = randomUUID(), subscriptionRef = randomUUID(), key = randomUUID();
    await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [actorId, email]);
    await owner.query("INSERT INTO public.clients(id,email,principal_id,lifecycle_stage) VALUES($1,$2,$3,'customer')", [clientId, email, actorId]);
    await owner.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,started_at,next_cycle_at) VALUES($1,$2,28,now()-interval '1 day',now()+interval '28 days')",
      [subscriptionRef, clientId]);
    const input = { action: 'cancel', reason: '  legacy retention  ', confirmedChargeTiming: false,
      survey: { reasonCode: 'retired_reason', comment: '  prior feedback  ' }, saveOffer: null };
    const receipt = await previousSubscriptions.createPostgresSubscriptionCommands({
      retentionReasonCodes: ['retired_reason'], lifecycleTerms: terms,
      async withTransaction(work) {
        const db = await runtime.connect();
        try { await db.query('BEGIN'); const value = await work(db); await db.query('COMMIT'); return value; }
        catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
      },
      async futureTerms() { throw new Error('starter_legacy_cancel_does_not_use_future_terms'); },
    }).apply({ ...input, actor: { kind: 'customer', clientId, actorId }, subscriptionId: subscriptionRef, idempotencyKey: key, now: new Date().toISOString() });
    if (receipt.outcome !== 'applied') throw new Error(`starter_predecessor_cancel_failed: ${receipt.reason}`);
    const { rows: [snapshot] } = await owner.query(`SELECT r.command->'payload' AS payload, r.command_fingerprint,
      to_jsonb(event) AS event FROM public.subscription_command_receipts r
      JOIN LATERAL (SELECT e.id,e.subscription_id,e.event_type,e.idempotency_key,e.payload,e.occurred_at,e.created_at,e.communication_subject_id
        FROM public.subscription_events e WHERE e.id=(r.result->>'eventId')::uuid) event ON true
      WHERE r.subscription_id=$1 AND r.idempotency_key=$2`, [subscriptionRef, key]);
    return { email, subscriptionRef, input, key, receipt, snapshot };
  }
  try {
    const installed = Object.values(configurations).filter(config => !options.configurations || options.configurations.includes(config.id));
    let externalOwner;
    if (options.databaseUrl) {
      enter('install');
      externalOwner = new pg.Pool({ connectionString: options.databaseUrl.href, connectionTimeoutMillis: 5000 });
      pools.add(externalOwner);
      const { rows } = await externalOwner.query(demonstrationMarkerQuery).catch(() => {
        throw proofDatabaseRefusal('starter_proof_database_marker_unreadable', 'The database marker could not be read.');
      });
      if (!installed.some(config => storeMarker(config) === rows[0]?.marker))
        throw proofDatabaseRefusal('starter_proof_database_marker_required', 'The database lacks the starter demonstration marker.');
      await emptyProofDatabase(externalOwner);
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (unit) {
      enter('build');
      await child('npm', ['run', 'typecheck']);
      await child('npm', ['run', 'build']);
    } else if (!options.staticRoot) {
      enter('build');
      // Name the store's config explicitly so Vite uses its payment-element mapping.
      await child('npx', ['--no', '--', 'vite', 'build', '--config', resolve(moduleDir, 'vite.config.ts')]);
    }
    const entries = [];
    if (options.configurations && installed.length !== options.configurations.length) throw new Error('starter_database_browser_configuration_unknown');
    for (const rawConfig of installed) {
      const liveQuantities = options.liveStock?.[rawConfig.id];
      const config = liveQuantities
        ? { ...rawConfig, purchase: { ...rawConfig.purchase, stock: { ...rawConfig.purchase.stock, quantities: { ...rawConfig.purchase.stock.quantities, ...liveQuantities } } } }
        : rawConfig;
      enter('install');
      let ownerUrl, owner;
      if (externalOwner) {
        ownerUrl = options.databaseUrl.href;
        owner = externalOwner;
      } else {
        const name = `starter-care-${process.pid}-${config.id}-${randomUUID().slice(0, 8)}`;
        containers.push(name);
        docker('run', '--detach', '--name', name, '--tmpfs', '/var/lib/postgresql/data:rw', '--label', 'dev.disposable=1', '--label', `dev.disposable.owner.pid=${process.pid}`, '--label', `dev.disposable.host=${hostname()}`, '--label', `dev.disposable.started=${Math.floor(Date.now() / 1000)}`, '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', '--env', 'POSTGRES_DB=neutral_store', '--publish', '127.0.0.1::5432', 'postgres:16');
        const endpoint = docker('port', name, '5432/tcp');
        ownerUrl = `postgresql://postgres@${endpoint}/neutral_store`;
        owner = new pg.Pool({ connectionString: ownerUrl });
        pools.add(owner);
        let ready = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          try {
            await owner.query('SELECT 1');
            ready = true;
            break;
          }
          catch { await delay(100); }
        }
        if (!ready) throw new Error('starter_database_browser_postgres_unavailable');
      }
      const runtime = new URL(ownerUrl);
      const installRole = decodeURIComponent(runtime.username);
      runtime.username = 'starter_runtime';
      runtime.searchParams.delete('password');
      runtime.password = externalOwner ? randomBytes(32).toString('hex') : '';
      for (const role of ['starter_runtime', 'starter_restore'])
        await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
          + (externalOwner && role === 'starter_runtime' ? ` PASSWORD '${scramVerifier(runtime.password, randomBytes(16))}'` : ''));
      const selection = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: installRole, migrationLogin: installRole, runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' };
      const migration = new pg.Pool({ connectionString: ownerUrl, options: qualifiedPostgresStartupOptions(selection) });
      pools.add(migration);
      const runner = createPlatformPostgresMigrationRunner({ connectionString: ownerUrl }, { installation: selection, poolFactory: () => migration });
      const runtimeUrl = runtime.href;
      let legacy;
      if (previousMigrations) {
        const prior = previousMigrations.createPlatformPostgresMigrationRunner({ connectionString: ownerUrl }, { installation: selection, poolFactory: () => migration });
        if (!(await prior.apply()).applied.length) throw new Error('starter_database_browser_predecessor_required');
        const priorRuntime = new pg.Pool({ connectionString: runtimeUrl });
        try {
          legacy = await Promise.all(market.locales.map(async locale =>
            [locale, await seedLegacyCancel(owner, priorRuntime, config.renewal.subscriptionCare.terms)]));
          legacy = Object.fromEntries(legacy);
        } finally { await priorRuntime.end(); }
      }
      enter('migrate');
      const applied = await runner.apply();
      if (previousMigrations && !applied.applied.length) throw new Error('starter_database_browser_upgrade_required');
      if ((await runner.status()).pending.length)
        throw new Error('starter_database_browser_installation_incomplete');
      enter('seed');
      if (!externalOwner) await owner.query(`COMMENT ON DATABASE neutral_store IS ${pg.escapeLiteral(storeMarker(config))}`);
      await applyDemoSeed(config, { connection: owner, installRole, runtimeRole: 'starter_runtime',
        catalogueRules: readStarterCatalogueRules(), close: async () => { } });
      // The installer turns on the alignment a store declares; without it the host offers no subscription.
      await installDemonstrationAlignment(config, true, () => new pg.Client({ connectionString: ownerUrl }), process.stderr);
      // An aligned store also needs a way to send a parcel before it sells a subscription.
      await installManualFulfillmentPort(config, () => new pg.Client({ connectionString: ownerUrl }), process.stderr);
      if (externalOwner) externalState = await mkdtemp(resolve(directory, 'proof-'));
      const state = externalState ?? resolve(directory, config.id);
      await mkdir(state, { recursive: true, mode: 0o700 });
      const publicationPasswordFile = resolve(state, 'publication-password');
      await provisionDemonstrationPublicationPassword(owner, publicationPasswordFile);
      const keyring = resolve(state, 'quote-key.json');
      await writeFile(keyring, JSON.stringify({ current: randomBytes(32).toString('base64url') }), { mode: 0o600 });
      const databaseUrlFile = externalOwner ? resolve(state, 'runtime-url') : undefined;
      if (databaseUrlFile) await writeFile(databaseUrlFile, runtimeUrl + '\n', { mode: 0o600, flag: 'wx' });
      const ownerUrlFile = externalOwner ? resolve(state, 'owner-url') : undefined;
      if (ownerUrlFile) await writeFile(ownerUrlFile, ownerUrl + '\n', { mode: 0o600, flag: 'wx' });
      if (prepareCatalogueTemplate) {
        for (const pool of [migration, owner]) {
          pools.delete(pool);
          await pool.end();
        }
        const control = new pg.Pool({ connectionString: new URL('/postgres', ownerUrl).href });
        try { await control.query('CREATE DATABASE catalogue_browser_template TEMPLATE neutral_store'); }
        finally { await control.end(); }
      }
      enter('run');
      const probe = createServer().listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const address = probe.address();
      if (!address || typeof address === 'string')
        throw new Error('starter_database_browser_port_required');
      const port = address.port;
      await new Promise(done => probe.close(() => done()));
      const host = spawn(process.execPath, ['--experimental-strip-types', resolve(moduleDir, 'host/server.ts'),
        '--configuration', config.id, '--port', String(port),
        ...(databaseUrlFile ? ['--database-url-file', databaseUrlFile] : ['--database-url', runtimeUrl]),
        ...(options.staticRoot ? ['--static-root', options.staticRoot] : []),
        '--quote-acceptance-key-file', keyring, '--catalogue-publication-password-file', publicationPasswordFile],
      { cwd: state, stdio: ['ignore', 'pipe', 'pipe'] });
      hosts.push(host);
      let logs = '';
      host.stdout?.on('data', value => { logs += value.toString(); });
      host.stderr?.on('data', value => { logs += value.toString(); });
      const baseURL = `http://127.0.0.1:${port}`;
      let ready = false;
      for (let attempt = 0; attempt < 150; attempt++) {
        try {
          if ((await fetch(`${baseURL}/api/config`)).ok) {
            ready = true;
            break;
          }
        }
        catch { /* wait for the owned host */ }
        if (host.exitCode !== null)
          break;
        await delay(100);
      }
      if (!externalOwner) await writeFile(resolve(state, 'host.private.log'), logs, { mode: 0o600 });
      if (!ready)
        throw new Error('starter_database_browser_host_unavailable');
      entries.push({ id: config.id, baseURL, state, upgrade, legacy, ...(ownerUrlFile ? { ownerUrlFile } : { runtimeUrl, ownerUrl }) });
    }
    await writeFile(resolve(application, '.context/database-ui-hosts.json'), JSON.stringify(entries.map(({ id, baseURL }) => ({ id, baseURL }))), { mode: 0o600 });
    await writeFile(resolve(directory, 'fixtures.json'), JSON.stringify(entries), { mode: 0o600 });
    try {
      await child('npx', ['--no', '--', 'playwright', 'test', '--config', `${managedPrefix}playwright.database.config.ts`, '--workers', '1', ...argv],
        { ...options.environment, OPENLUP_STOREFRONT_PROOF_STATIC_ROOT: options.staticRoot ?? '' });
    } catch (error) {
      if (!options.returnTestExit || error.exitCode === undefined) throw error;
      return error.exitCode;
    }
    return 0;
  }
  catch (error) {
    if (options.returnTestExit && !error.observed) {
      const code = /^qualified PostgreSQL installation refused: ([a-z0-9_]+)/u.exec(error.message)?.[1]
        ?? (/^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined);
      const detail = options.databaseUrl ? code : error.message;
      process.stderr.write(`storefront proof phase ${phase} failed${detail ? `: ${detail}` : ''}\n`);
    }
    throw error;
  }
  finally {
    enter(null);
    for (const host of hosts) {
      if (host.exitCode === null && host.signalCode === null) {
        const exit = once(host, 'exit');
        host.kill('SIGTERM');
        await exit;
      }
    }
    for (const pool of pools)
      await pool.end();
    if (externalState) await rm(externalState, { recursive: true, force: true });
    for (const name of containers) {
      try {
        docker('rm', '--force', '--volumes', name);
      }
      catch { /* only this recipe's named containers */ }
    }
  }
}
