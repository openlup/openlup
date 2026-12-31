// Back up and restore the database of the bundled Compose store in this directory.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, resolve, sep } from 'node:path';
import process, { env, umask } from 'node:process';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { storeMarkerRefusal } from './host/demonstration-marker.ts';
import { prepareRuntimeHandoff } from './host/runtime-database.ts';
import { refusal } from './installation/refusals.ts';
import { starterDiagnostic } from './shared/refusals.ts';

const kind = 'openlup-store-backup';
const members = ['database.dump', 'catalogue-builds.tar'];
const incoming = 'neutral_store_incoming';
const builds = '/application/.context/catalogue-builds';
const guide = 'node_modules/@openlup/core/docs/guide/upgrade/database-migrations.md';
const generalSteps = `Follow “Back up and restore the database” in ${guide}.`;
const previous = 'neutral_store_before_';
const projectName = /^[a-z0-9][a-z0-9_-]*$/u;
const configurationName = /^[a-z0-9][a-z0-9_-]{0,63}$/iu;
const versionName = /^(\d+)\.(\d+)\.(\d+)(?:-[a-zA-Z0-9.-]+)?$/u;
const usage = {
  backup: './lifecycle backup [--stop] [--database-url <url>] [--data-dir <dir>] [--configuration <id>] [--out <file>]',
  restore: './lifecycle restore <file> [--from <store>] [--database-url <url>] [--data-dir <dir>] [--configuration <id>] [--runtime-role <role>] [--fence-webhooks]',
};
const externalBuildExcludes = [
  '.publication-password', '.publication-*', '.pending-*', 'packs/.pending-*',
  '.incoming*', '.before-*', 'quote-acceptance-keyring.json', 'captured-messages',
  '*.tmp', '*.key', '*.pem', '*secret*', '*password*', 'backups',
].flatMap(pattern => ['--exclude', pattern]);
const ignoredDataEntries = /^(?:\.|backups$|catalogue-builds$|captured-messages$|quote-acceptance-keyring\.json$|running-configuration$|.*(?:secret|password).*|.*\.(?:tmp|key|pem)$)/iu;
const allowedArchiveMembers = new Set(['database.dump', 'catalogue-builds.tar', 'media-data.tar']);
const excludedInnerPath = /(?:^|\/)(?:\.publication-password|\.publication-|\.pending-|\.incoming|\.before-|quote-acceptance-keyring\.json|captured-messages|backups|\.env(?:$|\.)|.*(?:secret|password).*|.*\.(?:tmp|key|pem)$)/iu;
const preservedOwners = new Set(['platform_acquisition_owner', 'openlup_retained_import_owner']);
const safeRoleName = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u;
const requiredClusterGroupRoles = ['anon', 'authenticated', 'service_role', 'platform_acquisition_owner', 'platform_acquisition_runtime', 'openlup_retained_import_owner'];
const reservedGroupRoles = new Set(requiredClusterGroupRoles);
const runtimeGroupSpecs = [
  { group: 'service_role', inherit: true, set: true },
  { group: 'anon', inherit: false, set: true },
  { group: 'authenticated', inherit: false, set: true },
  { group: 'platform_acquisition_runtime', inherit: false, set: true },
];
const alterOwnerLine = /^ALTER (?:SCHEMA|TABLE|SEQUENCE|VIEW|MATERIALIZED VIEW|FUNCTION|PROCEDURE|AGGREGATE|TYPE|DOMAIN|FOREIGN TABLE|COLLATION|CONVERSION|EVENT TRIGGER|EXTENSION|FOREIGN DATA WRAPPER|LARGE OBJECT|PUBLICATION|SERVER|STATISTICS|SUBSCRIPTION|TABLESPACE|TEXT SEARCH (?:CONFIGURATION|DICTIONARY)) .+ OWNER TO (?:"([^"]+)"|([^\s;]+));\r?$/u;
const aclRoleLine = /^(?:GRANT|REVOKE)\s+[^;\n]+\s+ON\s+(?:SCHEMA|TABLE|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|TYPE|DOMAIN|DATABASE|FOREIGN\s+(?:DATA\s+WRAPPER|SERVER)|LARGE\s+OBJECT|PARAMETER|TABLESPACE)\s+[^;\n]+\s+(?:TO|FROM)\s+(?:"([^"]+)"|([^\s;]+))(?:\s+WITH\s+GRANT\s+OPTION)?;\r?$/u;
const alterDefaultAclLine = /^ALTER DEFAULT PRIVILEGES (?:FOR ROLE (?:"([^"]+)"|([^\s]+)) )?(?:IN SCHEMA .+ )?(?:GRANT|REVOKE) .+ (?:TO|FROM) (?:"([^"]+)"|([^\s;]+))(?:\s+WITH GRANT OPTION)?;\r?$/u;
const externalDbFactsQuery = `SELECT current_database() AS database_name, current_user::text AS login_role,
  (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS is_superuser,
  (SELECT rolcreaterole FROM pg_catalog.pg_roles WHERE rolname = current_user) AS has_createrole,
  pg_catalog.current_setting('server_version') AS server_version, pg_catalog.current_setting('server_version_num')::int4 AS server_version_num,
  pg_catalog.pg_database_size(current_database())::bigint AS database_bytes, pg_catalog.shobj_description(d.oid, 'pg_database') AS marker,
  pg_catalog.to_regclass('public.platform_schema_migrations') IS NOT NULL AS ledger_exists,
  ((SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','f','m','v','S') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%')
    + (SELECT count(*)::int FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname NOT LIKE 'pg_%')
    + (SELECT count(*)::int FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%')
    + (SELECT count(*)::int FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND t.typtype IN ('c','d','e','r','m') AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid=t.typrelid AND c.relkind IN ('r','p','v','m','f')))
    + (SELECT count(*)::int FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql')) AS foreign_objects
  FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()`;
const say = line => process.stderr.write(line + '\n');
const sqlText = value => `'${value.replaceAll("'", "''")}'`;

function externalDatabase() {
  return refusal('starter_backup_external_database', '/database', 'This store does not use the bundled Compose database.',
    'The command knows only the logins and the volume of the bundled database.', generalSteps, 'Rehearse the restore on a separate database.');
}
function storeRequired(observed) {
  return refusal('starter_backup_store_required', '/project', observed,
    'The command reads the project and configuration from the store that `./lifecycle up` started in this directory.',
    `Run \`./lifecycle up\` here with the store's usual configuration, project name and port. For your own database: ${generalSteps}`, 'Repeat the command.');
}
function parse(command, argv) {
  const options = {}, valued = { '--database-url': 'databaseUrl', '--data-dir': 'dataDir', '--configuration': 'configuration', ...(command === 'backup' ? { '--out': 'out' } : { '--runtime-role': 'runtimeRole' }) };
  let hasExternal = false;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index], eq = value.indexOf('='), flag = eq > 0 ? value.slice(0, eq) : value;
    if (Object.hasOwn(valued, flag)) {
      const key = valued[flag], got = eq > 0 ? value.slice(eq + 1) : argv[++index];
      if (options[key] !== undefined || !got || (eq < 0 && got.startsWith('--'))) throw invalidArguments(command);
      options[key] = got; hasExternal = true;
    } else if (command === 'restore' && value === '--fence-webhooks' && !options.fenceWebhooks) { options.fenceWebhooks = true; hasExternal = true; }
    else if (command === 'backup' && value === '--stop' && !options.stop) options.stop = true;
    else if (command === 'restore' && value === '--from' && !options.from && projectName.test(argv[index + 1] ?? '')) options.from = argv[++index];
    else if (command === 'restore' && !value.startsWith('-') && !options.file) options.file = value;
    else throw invalidArguments(command);
  }
  if ((command === 'restore' && !options.file) || (hasExternal && (options.stop || options.from))) throw invalidArguments(command);
  if (!options.databaseUrl && !options.stop && !options.from && env.DATABASE_URL?.trim()) { options.databaseUrl = env.DATABASE_URL.trim(); hasExternal = true; }
  return { ...options, external: hasExternal };
}
const upCommand = ({ project, port }, configuration) =>
  `COMPOSE_PROJECT_NAME=${project} OPENLUP_STARTER_PORT=${port ?? 4319} ./lifecycle up --configuration ${configuration}`;
let interrupted = false, committed = false;
/** Ctrl-C and a lost connection end the running step. The command itself stays until its next safe point, so that it can clean up. */
async function uninterrupted(action) {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'], hold = () => { interrupted = true; say(committed ? 'Interrupted. The change has begun, so the command finishes it.' : 'Interrupted. Stopping at the next safe point.'); };
  for (const signal of signals) process.on(signal, hold);
  // A terminal that is gone refuses every line. The work goes on without it.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  try { return await action(); } finally { for (const signal of signals) process.off(signal, hold); }
}
async function safePoint(failure) {
  // Signals wait while a child process runs synchronously. Let them arrive.
  await new Promise(done => setTimeout(done, 10));
  if (interrupted) throw failure('The command was interrupted.');
}
const invalidArguments = command => refusal('starter_argument_unknown', '/arguments', 'The arguments do not match this command.',
  'The command accepts only its documented options.', `Use \`${usage[command]}\`.`, 'Repeat the command.');

/** The store in this directory, its containers and its Compose settings. Nothing is changed here. */
async function findStore({ root, recordedProject, assertProjectFolder, assertDatabaseStorage }) {
  const recorded = await recordedProject(), selected = env.COMPOSE_PROJECT_NAME;
  if (recorded && selected && recorded !== selected) throw refusal('starter_runtime_project_mismatch', '/project',
    `This directory holds store ${recorded}, but COMPOSE_PROJECT_NAME names ${selected}.`, 'The variable may be left from another store. Nothing was changed.',
    'Unset COMPOSE_PROJECT_NAME, or change to the directory of the other store.', 'Repeat the command.');
  const childEnv = { ...env, OPENLUP_STARTER_PREFLIGHT_HANDOFF: '/dev/null' };
  const read = spawnSync('docker', ['compose', ...(recorded ? ['--project-name', recorded] : []), 'config', '--no-env-resolution', '--format', 'json'],
    { cwd: root, env: childEnv, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  let config;
  try { config = JSON.parse(read.stdout); } catch { throw storeRequired('Docker Compose could not read the settings of this store.'); }
  const project = recorded ?? config.name;
  if (!projectName.test(project ?? '')) throw starterDiagnostic('starter_runtime_project_record_invalid');
  if (!/^postgres:/u.test(config.services?.database?.image ?? '')) throw externalDatabase();
  assertProjectFolder(project, recorded);
  const compose = { args: ['compose', '--project-name', project], env: childEnv };
  assertDatabaseStorage(compose, config);
  const list = spawnSync('docker', ['ps', '--all', '--quiet', '--filter', `label=com.docker.compose.project=${project}`], { encoding: 'utf8' });
  const ids = list.stdout?.split('\n').filter(Boolean) ?? [];
  if (list.status !== 0) throw storeRequired('Docker did not list the containers of this store.');
  const found = ids.length ? spawnSync('docker', ['inspect', ...ids], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) : undefined;
  if (found && found.status !== 0) throw storeRequired('Docker did not describe the containers of this store.');
  const containers = found ? JSON.parse(found.stdout) : [];
  const service = name => containers.find(({ Config: { Labels: labels } }) => labels['com.docker.compose.service'] === name
    && labels['com.docker.compose.oneoff'] !== 'True');
  const application = service('application'), command = application?.Config.Cmd ?? [];
  const option = name => command.includes(name) ? command[command.indexOf(name) + 1] : undefined;
  const connection = option('--database-url');
  if (connection !== undefined && !/@database(?::5432)?\/neutral_store$/u.test(connection)) throw externalDatabase();
  return { project, recorded, application, database: service('database'), configuration: option('--configuration'), port: option('--port'),
    volume: config.volumes?.database?.name ?? `${project}_database`, compose };
}

/** With `finish`, the step runs in a session of its own. Neither Ctrl-C nor a lost connection then ends it halfway. */
async function composeStep({ root, composeOutput }, store, argv, failed, { input = '', finish = false } = {}) {
  const child = spawn('docker', [...store.compose.args, ...argv], { cwd: root, env: store.compose.env, detached: finish });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', text => { output += text; });
  child.stdin.on('error', () => {}).end(input);
  try { await finished(child, 'docker'); } catch (error) {
    composeOutput(output + (error.tail ?? ''), 8192);
    throw failed;
  }
  return output.trim();
}
const markerQuery = "SELECT coalesce(shobj_description(oid, 'pg_database'), '-') FROM pg_database WHERE datname = 'neutral_store'";
const administer = ['exec', '-T', 'database', 'psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'];

/** An interrupted stop can still take effect later. Finish it before the shop starts. */
async function startAgain(tools, store) {
  let started = true;
  for (const action of ['stop', 'start']) await composeStep(tools, store, [action, 'application'], undefined, { finish: true }).catch(() => { started = false; });
  say(started ? 'The shop is started again.' : `The shop may be stopped. Start it with \`${upCommand(store, store.configuration)}\`.`);
}

/** Run one process with its data on files or pipes, so that a large store never passes through memory. */
function finished(child, name) {
  let tail = '';
  child.stderr?.on('data', bytes => { tail = (tail + bytes).slice(-8192); });
  return new Promise((done, fail) => {
    child.once('error', fail);
    child.once('close', status => status === 0 ? done() : fail(Object.assign(new Error(`${name} failed`), { tail })));
  });
}
async function toFile(path, executable, argv, options) {
  const file = await open(path, 'wx', 0o600);
  try {
    await finished(spawn(executable, argv, { ...options, stdio: ['ignore', file.fd, 'pipe'] }), executable);
    await file.sync();
  } finally { await file.close(); }
}
async function fromMember(file, member, executable, argv, options) {
  const source = spawn('tar', ['-xOf', file, '--', member], { stdio: ['ignore', 'pipe', 'pipe'] });
  const target = spawn(executable, argv, { ...options, stdio: ['pipe', 'ignore', 'pipe'] });
  const results = await Promise.allSettled([finished(target, executable), finished(source, 'tar'), pipeline(source.stdout, target.stdin)]);
  const broken = results.find(result => result.status === 'rejected');
  if (broken) throw broken.reason;
}
async function memberDigest(file, member) {
  const source = spawn('tar', ['-xOf', file, '--', member], { stdio: ['ignore', 'pipe', 'pipe'] });
  const hash = createHash('sha256');
  let bytes = 0;
  await Promise.all([finished(source, 'tar'), (async () => {
    for await (const chunk of source.stdout) { hash.update(chunk); bytes += chunk.length; }
  })()]);
  return { sha256: hash.digest('hex'), bytes };
}
function readManifest(file) {
  const read = spawnSync('tar', ['-xOf', file, '--', 'manifest.json'], { encoding: 'utf8', maxBuffer: 65_536 });
  let manifest;
  try { manifest = JSON.parse(read.stdout); } catch { return; }
  const file_ = name => /^[a-f0-9]{64}$/u.test(manifest.files?.[name]?.sha256) && Number.isSafeInteger(manifest.files[name].bytes);
  const allFilesValid = manifest?.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files)
    && Object.keys(manifest.files).every(name => allowedArchiveMembers.has(name) && file_(name));
  if (read.status === 0 && manifest?.kind === kind && manifest.formatVersion === 1 && projectName.test(manifest.store)
    && configurationName.test(manifest.configuration) && versionName.test(manifest.openlupVersion)
    && Number.isSafeInteger(manifest.databaseBytes) && typeof manifest.databaseMarker === 'string'
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(manifest.createdAt) && members.every(file_) && allFilesValid) return manifest;
}
async function verifyMembers(file, manifest) {
  for (const name of Object.keys(manifest.files)) {
    const { sha256, bytes } = await memberDigest(file, name);
    if (sha256 !== manifest.files[name].sha256 || bytes !== manifest.files[name].bytes) throw new Error(`${name} differs`);
  }
}
const stamp = date => date.toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z');
const describe = ({ store, configuration, openlupVersion, createdAt }) =>
  `store ${store}, configuration ${configuration}, OpenLup ${openlupVersion}, ${createdAt}`;

export function parseExternalDbUrl(raw) {
  const invalidUrl = () => refusal('starter_external_database_url_invalid', '--database-url', 'The supplied database connection string is not a valid PostgreSQL URL or includes an options parameter.',
    'External backup and restore require a postgresql:// or postgres:// URL with host and database and without `?options=...`.', 'Supply a valid PostgreSQL URL via --database-url or DATABASE_URL without an options query parameter.', 'Repeat the command with a valid --database-url.');
  const trimmed = String(raw ?? '').trim(), parsed = URL.parse(trimmed), database = parsed?.pathname.replace(/^\/+/u, '') ?? '';
  if (!trimmed || (parsed?.protocol !== 'postgresql:' && parsed?.protocol !== 'postgres:') || !parsed.hostname || !database
    || [...parsed.searchParams.keys()].some(key => key.toLowerCase() === 'options')) throw invalidUrl();
  let queryPassword, password, finalSslMode;
  for (const [key, value] of [...parsed.searchParams.entries()]) {
    const lower = key.toLowerCase();
    if (lower === 'password') { queryPassword = value; parsed.searchParams.delete(key); }
    else if (lower === 'uselibpqcompat') parsed.searchParams.delete(key);
    else if (lower === 'sslmode') { finalSslMode = value; parsed.searchParams.delete(key); }
  }
  if (finalSslMode !== undefined) {
    parsed.searchParams.set('sslmode', finalSslMode.toLowerCase() === 'no-verify' ? 'require' : finalSslMode);
  }
  try { password = parsed.password ? decodeURIComponent(parsed.password) : queryPassword; } catch { throw invalidUrl(); }
  parsed.password = '';
  return { connectionString: trimmed, safeUrl: parsed.toString(), database, pgEnv: { ...env, COPYFILE_DISABLE: '1', ...(password !== undefined ? { PGPASSWORD: password } : {}) } };
}
function checkPgTools(names) {
  const missing = names.filter(name => spawnSync(name, ['--version'], { stdio: 'ignore' }).status !== 0);
  if (missing.length) throw refusal('starter_backup_tools_missing', '/backup', `Required PostgreSQL client tool${missing.length > 1 ? 's are' : ' is'} unavailable: ${missing.join(', ')}.`,
    'Portable external backup and restore invoke local PostgreSQL client binaries.', `Install PostgreSQL 16+ client tools (${names.join(', ')}) on PATH and retry.`, 'Repeat the command.');
}
async function readOpenlupVersion(root) {
  for (const path of [resolve(root, 'node_modules/@openlup/platform/package.json'), resolve(root, '../../packages/platform/package.json'), resolve(root, 'package-lock.json')]) {
    try {
      const data = JSON.parse(await readFile(path, 'utf8'));
      const version = path.endsWith('package-lock.json') ? data.packages?.['node_modules/@openlup/platform']?.version : data.version;
      if (versionName.test(version ?? '')) return version;
    } catch { /* Try next. */ }
  }
}
async function withTemporaryRoleGrants(db, dbInfo, facts, roles, pg, work, grantPublicCreate = false) {
  if (facts.is_superuser) return work();
  const roleIdent = pg.escapeIdentifier(String(facts.login_role)), granted = [], lockKey = "hashtextextended('openlup-starter-backup-role-window', 0)";
  await db.query(`SELECT pg_advisory_lock(${lockKey})`);
  try {
    for (const role of roles) {
      const { rows: [info] } = await db.query(`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS present,
        EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid=m.roleid JOIN pg_catalog.pg_roles u ON u.oid=m.member WHERE r.rolname=$1 AND u.rolname=current_user AND m.admin_option) AS has_admin,
        EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid=m.roleid JOIN pg_catalog.pg_roles u ON u.oid=m.member WHERE r.rolname=$1 AND u.rolname=current_user AND m.grantor=u.oid) AS self_granted`, [role]);
      if (info?.present && info.has_admin && !info.self_granted) {
        await db.query(`GRANT ${pg.escapeIdentifier(role)} TO ${roleIdent} WITH ADMIN FALSE, INHERIT TRUE, SET TRUE GRANTED BY ${roleIdent}`);
        granted.push(role);
        if (grantPublicCreate) await db.query(`GRANT CREATE ON SCHEMA public TO ${pg.escapeIdentifier(role)}`);
      }
    }
    return await work();
  } finally {
    let revokeError;
    if (granted.length) {
      const revokeAll = async client => {
        for (const role of granted) {
          if (grantPublicCreate) await client.query(`REVOKE CREATE ON SCHEMA public FROM ${pg.escapeIdentifier(role)}`);
          await client.query(`REVOKE ${pg.escapeIdentifier(role)} FROM ${roleIdent} GRANTED BY ${roleIdent}`);
        }
      };
      try { await revokeAll(db); } catch {
        const retry = new pg.Client({ connectionString: dbInfo.connectionString, connectionTimeoutMillis: 10_000 });
        try { await retry.connect(); await revokeAll(retry); } catch (error) { revokeError = error; } finally { await retry.end().catch(() => {}); }
      }
    }
    await db.query(`SELECT pg_advisory_unlock(${lockKey})`).catch(() => {});
    if (revokeError) throw refusal('starter_restore_incomplete', '/database', 'Temporary role privileges could not be revoked after the backup or restore operation.',
      'The migration login temporarily inherited reserved owner roles during dump or restore.', `Revoke ${granted.join(', ')} from ${facts.login_role} manually and verify role memberships.`, 'Inspect pg_auth_members before continuing.');
  }
}
async function inspectAndStageInnerTar(archiveFile, member, workDir, stagingDir, childOpts, invalid) {
  const inner = resolve(workDir, member), listTar = flag => {
    const res = spawnSync('tar', [flag, inner], { ...childOpts, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (res.status !== 0) throw new Error(res.stderr || 'tar list failed');
    return res.stdout.split('\n').filter(Boolean);
  };
  await toFile(inner, 'tar', ['-xOf', archiveFile, '--', member], childOpts); await mkdir(stagingDir, { mode: 0o700 });
  let verbose, names;
  try { [verbose, names] = [listTar('-tvf'), listTar('-tf')]; } catch { throw invalid(`The ${member} entry could not be listed.`); }
  if (verbose.some(line => (line[0] !== '-' && line[0] !== 'd') || line.includes(' -> ') || line.includes(' link to '))) throw invalid(`The ${member} entry contains a disallowed non-regular entry.`);
  for (const raw of names) {
    const norm = raw.replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (raw.startsWith('/') || raw.startsWith('\\') || raw.includes('\0') || norm.split('/').includes('..') || (norm && excludedInnerPath.test(norm))) throw invalid(`The ${member} entry contains a disallowed path.`);
  }
  await finished(spawn('tar', ['-xf', inner, '-C', stagingDir], { ...childOpts, stdio: ['ignore', 'ignore', 'pipe'] }), 'tar');
}
async function swapDirectories(parent, entries) {
  const completed = [], tag = stamp(new Date());
  try {
    for (const { name, staged } of entries) {
      const target = resolve(parent, name), prior = resolve(parent, `.before-${name}-${tag}`), existed = await lstat(target).then(() => true, () => false);
      if (existed) await rename(target, prior);
      try { await rename(staged, target); } catch (error) { if (existed) await rename(prior, target).catch(() => {}); throw error; }
      completed.push({ target, prior, existed });
    }
  } catch (error) {
    for (const { target, prior, existed } of completed.reverse()) { await rm(target, { recursive: true, force: true }).catch(() => {}); if (existed) await rename(prior, target).catch(() => {}); }
    throw error;
  }
  for (const { prior, existed } of completed) if (existed) await rm(prior, { recursive: true, force: true }).catch(() => {});
}
async function withExternalPg16(dbInfo, onError, again, work) {
  const { default: pg } = await import('pg'), db = new pg.Client({ connectionString: dbInfo.connectionString, connectionTimeoutMillis: 10_000 });
  try {
    await db.connect();
    const facts = (await db.query(externalDbFactsQuery)).rows[0];
    if (!facts || Math.trunc(Number(facts.server_version_num) / 10_000) !== 16)
      throw refusal('starter_external_postgres_version_unsupported', 'database', 'The target PostgreSQL server does not run major version 16.', 'The qualified-admin platform schema requires PostgreSQL 16.', 'Provision a PostgreSQL 16 database and point --database-url at it.', again);
    return await work(db, facts, pg);
  } catch (error) { if (error?.code && typeof error.observed === 'string') throw error; throw onError(); }
  finally { await db.end().catch(() => {}); }
}
async function writeExternalBackup(options, tools) {
  const dbInfo = parseExternalDbUrl(options.databaseUrl), again = `Run \`${usage.backup}\` again.`;
  checkPgTools(['pg_dump', 'pg_restore']);
  const failed = observed => refusal('starter_backup_failed', '/backup', observed, 'The new file was not kept. Earlier backups are unchanged.', 'Check the printed output, free disk space and database connectivity, then retry.', again);
  const config = await tools.selectConfiguration(options.configuration ?? (env.OPENLUP_CONFIGURATION?.trim() || undefined));
  const dataDir = resolve(tools.root, options.dataDir ?? (env.OPENLUP_DATA_DIR?.trim() || '.context')), openlupVersion = await readOpenlupVersion(tools.root);
  if (!versionName.test(openlupVersion ?? '')) throw failed('The OpenLup version of this store could not be read.');
  await withExternalPg16(dbInfo, () => failed('The external PostgreSQL database could not be read.'), again, async (db, facts, pg) => {
    const mismatch = storeMarkerRefusal(facts.marker ?? '', config); if (mismatch) throw mismatch;
    const other = await (await import('./host/job-admission.ts')).otherInstalledStore(db, config);
    if (other) throw refusal('starter_other_store_installed', '--configuration', `The database contains store \`${other}\`, not \`${config.id}\`.`, 'Each store backup must match its installed configuration.', `Pass \`--configuration ${other}\` or point --database-url at the database for \`${config.id}\`.`, again);
    umask(0o077);
    const at = new Date(), lower = config.id.toLowerCase(), storeSlug = projectName.test(lower) ? lower : `store-${lower.replace(/[^a-z0-9_-]/gu, '-')}`;
    const target = options.out ? resolve(tools.root, options.out) : resolve(dataDir, 'backups', `${storeSlug}-${stamp(at)}.tar`), directory = dirname(target);
    await mkdir(directory, { recursive: true, mode: 0o700 }); if (!options.out) await chmod(directory, 0o700);
    if (await lstat(target).then(() => true, () => false)) throw failed('A backup file already exists at the target path.');
    const work = await mkdtemp(resolve(directory, '.partial-')), childOpts = { cwd: tools.root, env: dbInfo.pgEnv };
    const step = async (observed, action) => { try { return await action(); } catch (error) { if (error.tail) tools.composeOutput(error.tail); throw failed(observed); } };
    try {
      await safePoint(failed);
      await withTemporaryRoleGrants(db, dbInfo, facts, ['platform_acquisition_owner'], pg, () => step('PostgreSQL did not complete the dump.', () => toFile(resolve(work, 'database.dump'), 'pg_dump', ['-Fc', `--dbname=${dbInfo.safeUrl}`], childOpts)));
      const buildsDir = resolve(dataDir, 'catalogue-builds'), emptyDir = resolve(work, '.empty-builds'), hasBuilds = await stat(buildsDir).then(entry => entry.isDirectory(), () => false);
      if (!hasBuilds) await mkdir(emptyDir, { mode: 0o700 });
      await step('The catalogue builds could not be archived.', () => toFile(resolve(work, 'catalogue-builds.tar'), 'tar', ['-C', hasBuilds ? buildsDir : emptyDir, ...externalBuildExcludes, '-cf', '-', '.'], childOpts));
      const archiveMembers = [...members], dataEntries = await readdir(dataDir).then(entries => entries.filter(name => !ignoredDataEntries.test(name)), () => []);
      if (dataEntries.length) {
        await step('The store data files could not be archived.', () => toFile(resolve(work, 'media-data.tar'), 'tar', ['-C', dataDir, ...externalBuildExcludes, '-cf', '-', '--', ...dataEntries], childOpts));
        archiveMembers.push('media-data.tar');
      }
      const manifest = { kind, formatVersion: 1, store: storeSlug, storeId: config.id, configuration: config.id, openlupVersion,
        postgresVersion: String(facts.server_version), databaseBytes: Number(facts.database_bytes), databaseMarker: String(facts.marker ?? ''), createdAt: at.toISOString(), files: {} };
      for (const name of archiveMembers) {
        const hash = createHash('sha256'), path = resolve(work, name), handle = await open(path);
        try { await pipeline(handle.createReadStream({ autoClose: false }), hash); } finally { await handle.close(); }
        manifest.files[name] = { sha256: hash.digest('hex'), bytes: (await stat(path)).size };
      }
      await writeFile(resolve(work, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
      const pending = resolve(work, 'backup.tar');
      await step('The backup file could not be written.', () => toFile(pending, 'tar', ['-cf', '-', '-C', work, '--', 'manifest.json', ...archiveMembers], childOpts));
      await step('The backup file did not pass the read-back check.', async () => {
        const kept = readManifest(pending), readback = resolve(work, 'readback.dump'); if (!kept) throw new Error('manifest differs');
        await verifyMembers(pending, kept);
        await toFile(readback, 'tar', ['-xOf', pending, '--', 'database.dump'], childOpts);
        await finished(spawn('pg_restore', ['-f', '/dev/null', readback], { ...childOpts, stdio: ['ignore', 'ignore', 'pipe'] }), 'pg_restore');
      });
      await safePoint(failed); await rename(pending, target);
      const parent = await open(directory); try { await parent.sync(); } finally { await parent.close(); }
      say(`Backup of ${describe(manifest)}`); process.stdout.write(target + '\n');
    } finally { await rm(work, { recursive: true, force: true }); }
  });
}

export const backup = (argv, tools) => uninterrupted(() => writeBackup(argv, tools));
async function writeBackup(argv, tools) {
  const parsed = parse('backup', argv);
  if (parsed.external) return writeExternalBackup(parsed, tools);
  const { stop } = parsed;
  await tools.admitProjectState();
  const unlock = await tools.lockProjectOperation();
  let work, stopped;
  try {
    const store = await findStore(tools);
    if (!store.database || !store.application || !configurationName.test(store.configuration ?? ''))
      throw storeRequired('No store was started from this directory.');
    if (!store.database.State.Running) throw storeRequired(`The database of store ${store.project} is not running.`);
    say(`Store: ${store.project} (${tools.root}), configuration ${store.configuration}`);
    // Customer data: only the owner of this directory may read any part of it.
    umask(0o077);
    const directory = resolve(tools.root, '.context/backups');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    for (const name of await readdir(directory)) if (name.startsWith('.partial-')) await rm(resolve(directory, name), { recursive: true, force: true });
    work = await mkdtemp(resolve(directory, '.partial-'));
    const failed = observed => refusal('starter_backup_failed', '/backup', observed,
      'The new file was not kept. Earlier backups are unchanged.', 'Check the printed output, the free disk space and the database, then retry.', `Run \`${usage.backup}\` again.`);
    const options = { cwd: tools.root, env: { ...store.compose.env, COPYFILE_DISABLE: '1' } };
    const step = async (observed, action) => {
      try { return await action(); }
      catch (error) {
        if (error.tail) tools.composeOutput(error.tail);
        throw failed(observed);
      }
    };
    const application = store.application.Id;
    stopped = stop && store.application.State.Running ? store : undefined;
    if (stop) {
      await composeStep(tools, store, ['stop', 'application'], failed('The shop could not be stopped.'));
      say('The shop is stopped. It takes no more orders.');
    }
    await safePoint(failed);
    const at = new Date();
    const dump = resolve(work, 'database.dump'), buildFiles = resolve(work, 'catalogue-builds.tar');
    // The dump first: a catalogue build is published only after its database record.
    await step('PostgreSQL did not complete the dump.', () => toFile(dump, 'docker',
      [...store.compose.args, 'exec', '-T', 'database', 'pg_dump', '-U', 'starter_install', '-Fc', 'neutral_store'], options));
    await step('The catalogue builds could not be copied.', () => toFile(buildFiles, 'docker',
      ['run', '--rm', '--network', 'none', '--volumes-from', `${application}:ro`, '--entrypoint', 'tar', store.database.Config.Image, '-C', builds,
        '--exclude=./.publication-password', '--exclude=./.publication-*', '--exclude=./.pending-*', '--exclude=./packs/.pending-*',
        '--exclude=./.incoming*', '--exclude=./.before-*', '-cf', '-', '.'], options));
    // Read the container, not its image. Docker removes the image of a running shop when a later build replaces it.
    const installed = spawnSync('sh', ['-c', 'docker cp "$1:/application/node_modules/@openlup/platform/package.json" - | tar -xOf - package.json', 'sh', application], { encoding: 'utf8' });
    let openlupVersion;
    try { openlupVersion = JSON.parse(installed.stdout).version; } catch { /* Refused below. */ }
    if (!versionName.test(openlupVersion ?? '')) throw failed('The OpenLup version of the running store could not be read.');
    const manifest = { kind, formatVersion: 1, store: store.project, configuration: store.configuration, openlupVersion,
      postgresVersion: await composeStep(tools, store, [...administer, '-c', 'SHOW server_version'], failed('The database did not answer.')),
      databaseBytes: Number(await composeStep(tools, store, [...administer, '-c', "SELECT pg_database_size('neutral_store')"], failed('The database did not answer.'))),
      databaseMarker: await composeStep(tools, store, [...administer, '-c', markerQuery], failed('The database did not answer.')),
      createdAt: at.toISOString(), files: {} };
    for (const name of members) {
      const hash = createHash('sha256'), path = resolve(work, name), file = await open(path);
      try { await pipeline(file.createReadStream({ autoClose: false }), hash); } finally { await file.close(); }
      manifest.files[name] = { sha256: hash.digest('hex'), bytes: (await stat(path)).size };
    }
    await writeFile(resolve(work, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    const pending = resolve(work, 'backup.tar');
    await step('The backup file could not be written.', () => toFile(pending, 'tar', ['-cf', '-', '-C', work, 'manifest.json', ...members], options));
    // Read the finished file back, and let PostgreSQL read every row of it.
    await step('The backup file did not pass the read-back check.', async () => {
      const kept = readManifest(pending);
      if (!kept) throw new Error('manifest differs');
      await verifyMembers(pending, kept);
      await fromMember(pending, 'database.dump', 'docker', [...store.compose.args, 'exec', '-T', 'database', 'pg_restore', '-f', '/dev/null'], options);
    });
    const target = resolve(directory, `${store.project}-${stamp(at)}.tar`);
    if (await lstat(target).then(() => true, () => false)) throw failed('A backup with this time already exists.');
    await safePoint(failed);
    await rename(pending, target);
    const parent = await open(directory);
    try { await parent.sync(); } finally { await parent.close(); }
    say(`Backup of ${describe(manifest)}`);
    say('It contains customer data. Copy it to a safe place outside this computer.');
    process.stdout.write(target + '\n');
    stopped = undefined;
  } finally {
    if (stopped) await startAgain(tools, stopped);
    if (work) await rm(work, { recursive: true, force: true });
    await unlock();
  }
}

const newer = (left, right) => {
  const [a, b] = [left, right].map(version => versionName.exec(version).slice(1, 4).map(Number));
  const index = a.findIndex((part, position) => part !== b[position]);
  return index >= 0 && a[index] > b[index];
};

const exchangeName = 'starter_restore_exchange';
const databaseTime = date => stamp(date).replace('T', '_').replace('Z', '');
const exchange = ['exec', '-T', 'database', 'psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', `dbname=postgres application_name=${exchangeName}`];
/** `take <time>` puts the builds in use aside for the database of that time, and takes the restored ones. It can run again after it stopped halfway,
 * also when a start in between has written builds. */
const take = `move() { if [ -e "$1" ]; then cp -Rp -- "$1" "$2/"; rm -rf -- "$1"; fi; }
take() {
  if [ ! -e ".before-$1" ]; then
    mkdir -p ".before-$1.part"
    for entry in *; do move "$entry" ".before-$1.part"; done
    mv ".before-$1.part" ".before-$1"
  fi
  for entry in ".incoming-$1"/*; do move "$entry" .; done
  rmdir ".incoming-$1"
}`;
const keptDatabases = async (tools, store, failed) => (await composeStep(tools, store, administer, failed,
  { input: `SELECT datname FROM pg_database WHERE datname ~ '^${previous}[0-9]{8}_[0-9]{6}$' ORDER BY 1` })).split('\n').filter(Boolean);
/** '1' or '0', and anything else if the database does not say. */
const isHeld = (tools, store, database) => composeStep(tools, store, ['exec', '-T', 'database', 'psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-U', 'starter_install', '-d', database],
  undefined, { finish: true, input: "SELECT count(*) FROM public.commerce_settings WHERE key = 'starter_jobs_hold'" }).catch(() => undefined);
/** One transaction. Its answer can get lost, and it can still take effect later. Then end its session, and ask which database is in use. */
async function exchangeDatabases(tools, store, taken, kept) {
  try {
    await composeStep(tools, store, exchange, undefined, { finish: true,
      input: `BEGIN;\nALTER DATABASE neutral_store RENAME TO ${kept};\nALTER DATABASE ${taken} RENAME TO neutral_store;\nCOMMIT;\n` });
    return 'done';
  } catch {
    const [ended, exchanged] = (await composeStep(tools, store, administer, undefined, { finish: true,
      input: `SELECT coalesce(bool_and(pg_terminate_backend(pid, 10000)), true) FROM pg_stat_activity WHERE application_name = '${exchangeName}';
SELECT count(*) FROM pg_database WHERE datname = '${kept}';\n` }).catch(() => '')).split('\n');
    return ended === 't' && ['0', '1'].includes(exchanged) ? exchanged === '1' ? 'done' : 'refused' : 'unknown';
  }
}
/** In a session of its own too. A lost terminal would end it with its first line. */
async function startStore({ root }, { project, port, configuration }) {
  say('Starting the store.');
  const child = spawn(process.execPath, [resolve(root, 'lifecycle.mjs'), 'up', '--configuration', configuration], { cwd: root, detached: true,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, COMPOSE_PROJECT_NAME: project, OPENLUP_STARTER_PORT: String(port) } });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => process.stderr.write(bytes));
  return finished(child, 'up').then(() => true, () => false);
}
function occupied(port) {
  return new Promise(done => {
    const probe = createServer().once('error', error => done(error.code === 'EADDRINUSE')).listen(port, '127.0.0.1', () => probe.close(() => done(false)));
  });
}

function scanSqlLexLine(line, lex) {
  const startedProtected = lex.dollarTag !== null || lex.quote !== null || lex.blockCommentDepth > 0;
  let touchedDollar = false, i = 0;
  while (i < line.length) {
    if (lex.dollarTag !== null) {
      const close = line.indexOf(lex.dollarTag, i);
      if (close < 0) break;
      i = close + lex.dollarTag.length; lex.dollarTag = null;
      continue;
    }
    if (lex.blockCommentDepth > 0) {
      if (line[i] === '/' && line[i + 1] === '*') { lex.blockCommentDepth++; i += 2; continue; }
      if (line[i] === '*' && line[i + 1] === '/') { lex.blockCommentDepth--; i += 2; continue; }
      i++; continue;
    }
    if (lex.quote !== null) {
      if (lex.quote === "'" && lex.quoteEscape && line[i] === '\\') { i += i + 1 < line.length ? 2 : 1; continue; }
      if (line[i] === lex.quote) {
        if (line[i + 1] === lex.quote) { i += 2; continue; }
        lex.quote = null; lex.quoteEscape = false; i++;
        continue;
      }
      i++; continue;
    }
    const ch = line[i];
    if (ch === '-' && line[i + 1] === '-') break;
    if (ch === '/' && line[i + 1] === '*') { lex.blockCommentDepth = 1; i += 2; continue; }
    if (ch === "'" || ch === '"') {
      lex.quote = ch;
      lex.quoteEscape = ch === "'" && i > 0 && (line[i - 1] === 'E' || line[i - 1] === 'e') && (i === 1 || !/[A-Za-z0-9_$]/u.test(line[i - 2]));
      i++; continue;
    }
    if (ch === '$' && (i === 0 || !/[A-Za-z0-9_$]/u.test(line[i - 1]))) {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(line.slice(i));
      if (match) { lex.dollarTag = match[0]; touchedDollar = true; i += match[0].length; continue; }
    }
    i++;
  }
  return startedProtected || touchedDollar || lex.dollarTag !== null || lex.quote !== null || lex.blockCommentDepth > 0;
}
export async function* filterRestoreSql(source, existingRoles, facts) {
  const decoder = new StringDecoder('utf8');
  const lex = { dollarTag: null, quote: null, quoteEscape: false, blockCommentDepth: 0 };
  let carry = '', inHeader = true, inCopy = false;
  const processLine = line => {
    if (inCopy) { if (line === '\\.' || line === '\\.\r') inCopy = false; return line; }
    if (scanSqlLexLine(line, lex)) return line;
    if (inHeader) {
      const trimmed = line.trim();
      if (trimmed === 'SET transaction_timeout = 0;') return undefined;
      if (trimmed && !trimmed.startsWith('--') && !trimmed.startsWith('SET ') && !trimmed.startsWith('\\') && !trimmed.startsWith('SELECT pg_catalog.set_config(')) inHeader = false;
    }
    if (/^COPY\s+.+\s+FROM\s+stdin;\r?$/u.test(line)) { inCopy = true; return line; }
    if (/^COMMENT ON EXTENSION /u.test(line)) return undefined;
    const owner = alterOwnerLine.exec(line);
    if (owner && !preservedOwners.has(owner[1] ?? owner[2])) return undefined;
    const acl = aclRoleLine.exec(line);
    if (acl) {
      const role = acl[1] ?? acl[2];
      if (role && role.toUpperCase() !== 'PUBLIC' && !existingRoles.has(role)) return undefined;
    }
    const defaultAcl = alterDefaultAclLine.exec(line);
    if (defaultAcl) {
      const forRole = defaultAcl[1] ?? defaultAcl[2], grantee = defaultAcl[3] ?? defaultAcl[4];
      if ((forRole && (!existingRoles.has(forRole) || (!facts.is_superuser && forRole !== String(facts.login_role))))
        || (grantee && grantee.toUpperCase() !== 'PUBLIC' && !existingRoles.has(grantee))) return undefined;
    }
    return line;
  };
  for await (const chunk of source) {
    const lines = (carry + decoder.write(chunk)).split('\n'); carry = lines.pop() ?? '';
    for (const line of lines) { const out = processLine(line); if (out !== undefined) yield out + '\n'; }
  }
  const tail = carry + decoder.end();
  if (tail) { const out = processLine(tail); if (out !== undefined) yield out; }
}
async function inspectExternalClusterRoles(db, facts, pg, again) {
  const { rows } = await db.query('SELECT rolname::text AS name FROM pg_catalog.pg_roles');
  const existing = new Set(rows.map(row => String(row.name)));
  const missing = requiredClusterGroupRoles.filter(role => !existing.has(role));
  if (missing.length && !facts.is_superuser && !facts.has_createrole) {
    const loginIdent = pg.escapeIdentifier(String(facts.login_role));
    const remedySql = missing.flatMap(role => {
      const groupIdent = pg.escapeIdentifier(role);
      return [
        `CREATE ROLE ${groupIdent} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;`,
        `GRANT ${groupIdent} TO ${loginIdent} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;`,
      ];
    });
    throw refusal('starter_restore_cluster_roles_required', '/database',
      `Target PostgreSQL cluster is missing required platform group role${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.`,
      'Cluster-global NOLOGIN group roles are not included in pg_dump, and the restore login lacks CREATEROLE to create them. Nothing was changed.',
      `Use a restore login with CREATEROLE (such as openlup_migrator), or pre-create the missing roles with ADMIN OPTION for the restore login as a superuser or role admin before retrying: ${remedySql.join(' ')}`, again);
  }
  return { existing, missing };
}
async function createMissingClusterGroupRoles(db, existing, missing, pg) {
  for (const role of missing) {
    const statement = `CREATE ROLE ${pg.escapeIdentifier(role)} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;`;
    try { await db.query(statement); } catch (error) {
      if (error?.code !== '42710') throw error;
    }
    existing.add(role);
  }
}
async function restoreExternalDump(dumpFile, dbInfo, targetIsEmpty, tools, existingRoles, facts) {
  const opts = { cwd: tools.root, env: dbInfo.pgEnv };
  const restore = spawn('pg_restore', [...(targetIsEmpty ? [] : ['--clean', '--if-exists']), '-f', '-', dumpFile], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  const psql = spawn('psql', ['-X', '-q', '--single-transaction', '-v', 'ON_ERROR_STOP=1', `--dbname=${dbInfo.safeUrl}`], { ...opts, stdio: ['pipe', 'ignore', 'pipe'] });
  const broken = (await Promise.allSettled([finished(psql, 'psql'), finished(restore, 'pg_restore'),
    pipeline(restore.stdout, source => filterRestoreSql(source, existingRoles, facts), psql.stdin)])).find(result => result.status === 'rejected');
  if (broken) throw broken.reason;
}
async function reconcileExternalRuntimeGrants(db, facts, databaseName, runtimeRole, pg, again) {
  const dbIdent = pg.escapeIdentifier(databaseName);
  if (!runtimeRole) {
    const hasMember = Boolean((await db.query(`SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      WHERE r.rolname = 'service_role' AND u.rolcanlogin AND NOT u.rolsuper
        AND m.inherit_option AND m.set_option
    ) AS ok`)).rows[0]?.ok);
    if (!hasMember) {
      say(`Warning: No non-superuser login role has service_role membership (cluster-global role memberships are not included in pg_dump). Pass --runtime-role <role> (or set OPENLUP_RUNTIME_ROLE) during restore, or grant memberships before starting web/worker: GRANT CONNECT ON DATABASE ${dbIdent} TO <runtime_role>; GRANT service_role TO <runtime_role> WITH ADMIN FALSE, INHERIT TRUE, SET TRUE; GRANT anon, authenticated, platform_acquisition_runtime TO <runtime_role> WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;`);
    }
    return;
  }
  const runtimeIdent = pg.escapeIdentifier(runtimeRole), loginIdent = pg.escapeIdentifier(String(facts.login_role));
  const readConnect = async () => Boolean((await db.query("SELECT pg_catalog.has_database_privilege($1, $2, 'CONNECT') AS ok", [runtimeRole, databaseName])).rows[0]?.ok);
  const readGroupState = async group => (await db.query(`SELECT
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      WHERE r.rolname = $1 AND u.rolname = current_user AND m.admin_option
    ) AS has_admin,
    count(m.roleid)::int AS edge_count,
    count(m.roleid) FILTER (WHERE m.grantor <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user))::int AS other_grantor_edges,
    coalesce(array_agg(DISTINCT pg_catalog.pg_get_userbyid(m.grantor)::text ORDER BY pg_catalog.pg_get_userbyid(m.grantor)::text) FILTER (WHERE m.roleid IS NOT NULL), ARRAY[]::text[]) AS grantors,
    coalesce(bool_or(m.admin_option), false) AS has_admin_opt,
    coalesce(bool_or(m.inherit_option), false) AS has_inherit_opt,
    coalesce(bool_or(m.set_option), false) AS has_set_opt
    FROM pg_catalog.pg_roles r
    LEFT JOIN pg_catalog.pg_auth_members m ON m.roleid = r.oid
      AND m.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $2)
    WHERE r.rolname = $1 GROUP BY r.oid`, [group, runtimeRole])).rows[0];
  const isExact = (state, spec) => Boolean(state && state.edge_count > 0 && state.has_admin_opt === false
    && state.has_inherit_opt === spec.inherit && state.has_set_opt === spec.set);
  if (!(await readConnect())) {
    const ownsDb = Boolean((await db.query('SELECT pg_catalog.pg_get_userbyid(datdba) = current_user AS ok FROM pg_catalog.pg_database WHERE datname = $1', [databaseName])).rows[0]?.ok);
    if (facts.is_superuser || ownsDb) await db.query(`GRANT CONNECT ON DATABASE ${dbIdent} TO ${runtimeIdent}`).catch(() => {});
  }
  for (const spec of runtimeGroupSpecs) {
    const state = await readGroupState(spec.group);
    const safeToGrant = state && !isExact(state, spec) && state.other_grantor_edges === 0
      && state.has_admin_opt === false && (spec.inherit || state.has_inherit_opt === false);
    if (safeToGrant && (facts.is_superuser || state.has_admin)) {
      await db.query(`GRANT ${pg.escapeIdentifier(spec.group)} TO ${runtimeIdent} WITH ADMIN FALSE, INHERIT ${spec.inherit ? 'TRUE' : 'FALSE'}, SET TRUE${facts.is_superuser ? '' : ` GRANTED BY ${loginIdent}`}`).catch(() => {});
    }
  }
  const missingSql = [];
  if (!(await readConnect())) missingSql.push(`GRANT CONNECT ON DATABASE ${dbIdent} TO ${runtimeIdent};`);
  for (const spec of runtimeGroupSpecs) {
    const finalState = await readGroupState(spec.group);
    if (!isExact(finalState, spec)) {
      const groupIdent = pg.escapeIdentifier(spec.group);
      for (const grantor of Array.isArray(finalState?.grantors) ? finalState.grantors : []) {
        missingSql.push(`REVOKE ${groupIdent} FROM ${runtimeIdent} GRANTED BY ${pg.escapeIdentifier(String(grantor))};`);
      }
      missingSql.push(`GRANT ${groupIdent} TO ${runtimeIdent} WITH ADMIN FALSE, INHERIT ${spec.inherit ? 'TRUE' : 'FALSE'}, SET TRUE;`);
    }
  }
  if (missingSql.length) {
    throw refusal('starter_restore_runtime_grants_required', '/database',
      `Runtime role ${runtimeRole} is missing required database or group role grants after restore.`,
      'Cluster-global role memberships are not included in pg_dump, and the restore login could not grant all required runtime memberships.',
      `Run as a superuser or role admin, then verify runtime startup: ${missingSql.join(' ')}`, again);
  }
}

async function loadExternalBackup(options, tools) {
  const dbInfo = parseExternalDbUrl(options.databaseUrl), file = resolve(tools.root, options.file), again = `Run \`${usage.restore}\` again.`;
  const runtimeRole = options.runtimeRole ?? (env.OPENLUP_RUNTIME_ROLE?.trim() || undefined);
  if (runtimeRole !== undefined && (!safeRoleName.test(runtimeRole) || runtimeRole.toUpperCase() === 'PUBLIC' || runtimeRole.startsWith('pg_') || reservedGroupRoles.has(runtimeRole))) {
    throw refusal('starter_argument_unknown', '--runtime-role', `Invalid runtime role name: ${runtimeRole}.`,
      'The runtime role must be a valid non-reserved PostgreSQL role identifier. Nothing was changed.',
      `Pass a valid non-superuser login role to --runtime-role or OPENLUP_RUNTIME_ROLE (${usage.restore}).`, again);
  }
  checkPgTools(['pg_restore', 'psql']);
  const invalid = observed => refusal('starter_restore_file_invalid', '/file', observed, 'The file is incomplete, changed or not a backup of this command. Nothing was changed.', `Use a complete file that \`./lifecycle backup\` wrote. For a plain dump: ${generalSteps}`, again);
  if (!await stat(file).then(found => found.isFile(), () => false)) throw invalid('The backup file was not found.');
  const manifest = readManifest(file); if (!manifest) throw invalid('The file has no readable backup description.');
  const here = await realpath(tools.root), real = await realpath(file);
  if (real.startsWith(here + sep) && !real.startsWith(resolve(here, '.context') + sep)) throw refusal('starter_restore_file_invalid', '/file', 'The backup file is inside the store directory.', 'The store image and the repository would copy the customer data in it. Nothing was changed.', 'Move the file out of the store directory or into its .context/backups.', again);
  const selectedId = options.configuration ?? (env.OPENLUP_CONFIGURATION?.trim() || manifest.configuration);
  if (selectedId !== manifest.configuration) throw refusal('starter_restore_other_store', '/file', `The backup holds configuration ${manifest.configuration}, not ${selectedId}.`, 'A restore must match the store configuration. Nothing was changed.', `Pass \`--configuration ${manifest.configuration}\` or choose a backup of ${selectedId}.`, again);
  const configuration = await tools.selectConfiguration(manifest.configuration), manifestMarkerRefusal = storeMarkerRefusal(manifest.databaseMarker, configuration);
  if (manifestMarkerRefusal) throw refusal('starter_restore_other_store', '/file', `The backup does not fit the configuration here. ${manifestMarkerRefusal.observed}`, 'A demo and each test store use separate databases. Nothing was changed.', 'Restore into a matching store configuration and database.', again);
  const localVersion = await readOpenlupVersion(tools.root);
  if (!versionName.test(localVersion ?? '') || newer(manifest.openlupVersion, localVersion)) throw refusal('starter_restore_version_newer', '/file', `The backup comes from OpenLup ${manifest.openlupVersion}, and this directory has ${localVersion ?? 'no readable version'}.`, 'An older version cannot run a newer database. Nothing was changed.', `Use a store directory with OpenLup ${manifest.openlupVersion} or newer.`, again);
  const untouched = observed => refusal('starter_restore_failed', '/restore', observed, 'The restore stopped before modifying the target database.', 'Check the printed output and target database connectivity, then retry.', again);
  const incomplete = observed => refusal('starter_restore_incomplete', '/restore', observed, 'The target database was restored, but post-restore finalization did not finish.', 'Inspect `./lifecycle jobs status`, verify the database marker and data directory, then repeat or finish recovery.', again);
  say('Checking the backup file.');
  try { await verifyMembers(file, manifest); } catch { await safePoint(untouched); throw invalid('The file does not match its own checksums.'); }
  const dataDir = resolve(tools.root, options.dataDir ?? (env.OPENLUP_DATA_DIR?.trim() || '.context')), childOpts = { cwd: tools.root, env: dbInfo.pgEnv };
  const { otherInstalledStore } = await import('./host/job-admission.ts'), { holdStoreJobs } = await import('./installation/held-jobs.ts');
  let dbRestored = false, holdWritten = false;
  await withExternalPg16(dbInfo, () => dbRestored ? incomplete(`The target database was restored${holdWritten ? ' and held' : ''}, but finalization failed.`) : untouched('The external PostgreSQL restore could not complete.'), again, async (db, facts, pg) => {
    if (runtimeRole) {
      const roleRow = (await db.query('SELECT rolcanlogin, rolsuper FROM pg_catalog.pg_roles WHERE rolname = $1', [runtimeRole])).rows[0];
      if (!roleRow || !roleRow.rolcanlogin || roleRow.rolsuper || runtimeRole === String(facts.login_role)) {
        throw refusal('starter_restore_runtime_role_invalid', '--runtime-role',
          `Runtime role \`${runtimeRole}\` does not exist, cannot log in, is a superuser, or matches the restore login.`,
          'External restore requires --runtime-role / OPENLUP_RUNTIME_ROLE to name an existing non-superuser login role distinct from the restore login. Nothing was changed.',
          'Create the restricted runtime login role first or pass the intended --runtime-role.', again);
      }
    }
    const databaseName = String(facts.database_name), currentMarker = String(facts.marker ?? ''), targetIsEmpty = !facts.ledger_exists, otherDbFix = 'Point --database-url at an empty database or the matching store database.';
    if (targetIsEmpty && Number(facts.foreign_objects) !== 0) throw refusal('starter_external_database_not_empty', 'database', 'The target database already contains user objects without a platform migration ledger.', 'External restore writes only to an empty database or one already installed for the same store.', 'Point --database-url at an empty PostgreSQL 16 database.', again);
    if ((targetIsEmpty ? currentMarker : true) && currentMarker !== manifest.databaseMarker) {
      const mismatch = storeMarkerRefusal(currentMarker, configuration);
      throw (!targetIsEmpty || mismatch?.code === 'store_mode_mismatch') && mismatch ? mismatch : refusal('starter_restore_other_store', 'database', 'The target database carries a different store marker.', 'Nothing was changed.', otherDbFix, again);
    }
    const otherStore = !targetIsEmpty ? await otherInstalledStore(db, configuration) : undefined;
    if (otherStore) throw refusal('starter_restore_other_store', 'database', `The target database belongs to store \`${otherStore}\`, not \`${configuration.id}\`.`, 'A restore replaces the orders and products of the target database. Nothing was changed.', otherDbFix, again);
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const workDir = await mkdtemp(resolve(dataDir, '.restore-work-')), stagedBuilds = resolve(workDir, 'builds'), dumpFile = resolve(workDir, 'database.dump');
    const stagedMedia = Object.hasOwn(manifest.files, 'media-data.tar') ? resolve(workDir, 'media') : undefined;
    try {
      await inspectAndStageInnerTar(file, 'catalogue-builds.tar', workDir, stagedBuilds, childOpts, invalid);
      if (stagedMedia) await inspectAndStageInnerTar(file, 'media-data.tar', workDir, stagedMedia, childOpts, invalid);
      await toFile(dumpFile, 'tar', ['-xOf', file, '--', 'database.dump'], childOpts);
      const { existing: existingRoles, missing: missingGroupRoles } = await inspectExternalClusterRoles(db, facts, pg, again);
      await safePoint(untouched); committed = true;
      await createMissingClusterGroupRoles(db, existingRoles, missingGroupRoles, pg);
      await withTemporaryRoleGrants(db, dbInfo, facts, ['platform_acquisition_owner', 'openlup_retained_import_owner'], pg, async () => {
        try { await restoreExternalDump(dumpFile, dbInfo, targetIsEmpty, tools, existingRoles, facts); } catch (error) { if (error.tail) tools.composeOutput(error.tail); throw untouched('PostgreSQL could not load the backup.'); }
      }, true);
      dbRestored = true;
      await holdStoreJobs(db, configuration, { reason: 'transfer', backupAt: manifest.createdAt, fenceWebhooks: true });
      holdWritten = true;
      if (targetIsEmpty || currentMarker !== manifest.databaseMarker) await db.query(`COMMENT ON DATABASE ${pg.escapeIdentifier(databaseName)} IS ${pg.escapeLiteral(manifest.databaseMarker)}`);
      const swaps = [{ name: 'catalogue-builds', staged: stagedBuilds }];
      if (stagedMedia) for (const entry of await readdir(stagedMedia)) if (!ignoredDataEntries.test(entry)) swaps.push({ name: entry, staged: resolve(stagedMedia, entry) });
      await swapDirectories(dataDir, swaps);
      await reconcileExternalRuntimeGrants(db, facts, databaseName, runtimeRole, pg, again);
      say(`Restored ${basename(file)} into database ${databaseName}. Recurring jobs and provider webhooks are held until released with \`./lifecycle jobs release\`.`);
    } finally { await rm(workDir, { recursive: true, force: true }).catch(() => {}); }
  });
}

export const restore = (argv, tools) => uninterrupted(() => loadBackup(argv, tools));
async function loadBackup(argv, tools) {
  const parsed = parse('restore', argv);
  if (parsed.external) return loadExternalBackup(parsed, tools);
  const { file: given, from } = parsed;
  const file = resolve(tools.root, given);
  const invalid = observed => refusal('starter_restore_file_invalid', '/file', observed, 'The file is incomplete, changed or not a backup of this command. Nothing was changed.',
    `Use a complete file that \`./lifecycle backup\` wrote. For a plain dump: ${generalSteps}`, `Run \`${usage.restore}\` again.`);
  if (!await stat(file).then(found => found.isFile(), () => false)) throw invalid('The backup file was not found.');
  const manifest = readManifest(file);
  if (!manifest) throw invalid('The file has no readable backup description.');
  // The image build and a commit would copy customer data from any other place in the directory.
  const here = await realpath(tools.root), real = await realpath(file);
  if (real.startsWith(here + sep) && !real.startsWith(resolve(here, '.context') + sep)) throw refusal('starter_restore_file_invalid', '/file',
    'The backup file is inside the store directory.', 'The store image and the repository would copy the customer data in it. Nothing was changed.',
    'Move the file out of the store directory or into its .context/backups.', `Run \`${usage.restore}\` again.`);
  await tools.admitProjectState();
  const unlock = await tools.lockProjectOperation();
  let handoff, next;
  try {
    const store = await findStore(tools);
    say(`Store: ${store.project} (${tools.root})`);
    say(`Backup: ${describe(manifest)}`);
    const again = `Run \`${usage.restore}\` again.`;
    const differs = manifest.store !== store.project ? `it holds store ${manifest.store}`
      : store.configuration && store.configuration !== manifest.configuration ? `it holds configuration ${manifest.configuration}, and this store runs ${store.configuration}` : undefined;
    // The volume survives `down`, which also clears the record of the project name.
    const nearby = manifest.store !== store.project && spawnSync('docker', ['volume', 'inspect', `${manifest.store}_database`], { stdio: 'ignore' }).status === 0
      ? ` The data of store ${manifest.store} is on this computer. To restore that store, work in its directory. After \`./lifecycle down\`, start it first, with its own port for PORT: \`${
        upCommand({ project: manifest.store, port: 'PORT' }, manifest.configuration)}\`.` : '';
    if (from ? from !== manifest.store : differs) throw refusal('starter_restore_other_store', '/file',
      `The backup does not belong to store ${store.project}: ${differs ?? `it holds store ${manifest.store}, not ${from}`}.`,
      'A restore replaces the orders and products of this store. Nothing was changed.',
      `Choose a backup of this store.${nearby} To move the other store here, repeat with \`--from ${manifest.store}\`.`, again);
    // The database comment names the store and its mode. A demo never replaces a real store, and the reverse.
    const configuration = await tools.selectConfiguration(manifest.configuration);
    const other = storeMarkerRefusal(manifest.databaseMarker, configuration);
    if (other) throw refusal('starter_restore_other_store', '/file', `The backup does not fit the configuration here. ${other.observed}`,
      'A demo and each test store use separate databases. Nothing was changed.', 'Restore in the directory of the store that made the backup, or in a copy of it.', again);
    const lock = JSON.parse(await readFile(resolve(tools.root, 'package-lock.json'), 'utf8'));
    const version = lock.packages?.['node_modules/@openlup/platform']?.version;
    if (!versionName.test(version ?? '') || newer(manifest.openlupVersion, version)) throw refusal('starter_restore_version_newer', '/file',
      `The backup comes from OpenLup ${manifest.openlupVersion}, and this directory has ${version ?? 'no readable version'}.`,
      'An older version cannot run a newer database. Nothing was changed.', `Use the store directory with OpenLup ${manifest.openlupVersion} or newer.`, again);
    const volumeExists = spawnSync('docker', ['volume', 'inspect', store.volume], { stdio: 'ignore' }).status === 0;
    if (volumeExists && !store.recorded) throw storeRequired(`The database volume ${store.volume} exists, but this directory has no record of it.`);
    const { parseStarterPort } = await import('./shared/config.ts');
    const port = parseStarterPort(env.OPENLUP_STARTER_PORT || store.port, configuration.publicOrigin === undefined);
    say(`Port: ${port}${env.OPENLUP_STARTER_PORT || store.port ? '' : ' (the default, because no container of this store names another one)'}`);
    const running = store.application?.State.Running;
    if (!(running && Number(store.port) === port) && await occupied(port)) throw refusal('starter_restore_failed', '/port', `Another program uses port ${port}.`,
      'The restored store could not start there. Nothing was changed.', 'Stop that program, or set OPENLUP_STARTER_PORT to a free port.', again);
    let serves = running;
    const start = upCommand({ project: store.project, port }, store.configuration ?? manifest.configuration);
    const untouched = observed => refusal('starter_restore_failed', '/restore', observed,
      volumeExists ? `The restore stopped before the change. The store uses the same database as before this command.${serves ? ' The shop still serves.' : running ? '' : ` The shop does not run. Start it with \`${start}\`.`}` : 'The restore stopped before the store was opened.',
      'Check the printed output and the free disk space, then retry.', again);
    say('Checking the backup file.');
    try { await verifyMembers(file, manifest); } catch { await safePoint(untouched); throw invalid('The file does not match its own checksums.'); }

    const run = (argv, observed, options) => composeStep(tools, store, argv, untouched(observed), options);
    const sql = (input, observed = 'The database refused a restore step.') => run(administer, observed, { input });
    const options = { cwd: tools.root, env: store.compose.env };
    const load = async (member, argv, observed) => {
      try { await fromMember(file, member, 'docker', [...store.compose.args, ...argv], options); }
      catch (error) { if (error.tail) tools.composeOutput(error.tail); throw untouched(observed); }
    };
    await tools.recordProject(store.project);
    handoff = prepareRuntimeHandoff(store.project, [tools.root]);
    Object.assign(store.compose.env, handoff.environment);
    say('Building the store image.');
    await run(['build'], 'The store image could not be built.');
    if (!store.database?.State.Running) await run(['up', '--wait', 'database'], `The database did not start. \`./lifecycle up\` names the reason. Then follow “If the database does not start” in ${guide}.`);
    if (await sql(`SELECT count(*) FROM pg_hba_file_rules WHERE '${incoming}' = ANY(database)`) === '0') throw refusal('starter_restore_update_required', '/database',
      'The running database does not know the restore login rule yet.', 'The database was started by an earlier starter version. Nothing was changed.',
      `Run \`${upCommand(store, store.configuration ?? manifest.configuration)}\` once, then repeat the restore.`, again);
    const container = (...argv) => ['run', '--rm', '--no-deps', '-T', 'installation', ...argv];
    const existing = await sql(markerQuery);
    const mismatch = existing && storeMarkerRefusal(existing, configuration);
    if (mismatch) throw mismatch;
    // A new server has no logins yet. The installer creates them with an empty store, which is removed below.
    if (!existing) await run(container('node', 'lifecycle.mjs', 'restore-prepare', '--configuration', manifest.configuration), 'The new database server could not be prepared.');

    await safePoint(untouched);
    // A full volume stops PostgreSQL itself, and with it the shop.
    const free = 1024 * Number(await run(['exec', '-T', 'database', 'sh', '-c', 'df -Pk "$PGDATA" | awk \'END { print $4 }\''], 'The free disk space could not be read.'));
    if (!(free > 2 * manifest.databaseBytes + 256 * 1024 * 1024)) throw untouched(
      `The restore needs ${Math.ceil(2 * manifest.databaseBytes / 1024 ** 2) + 256} MB of free space for Docker volumes, and ${Math.floor(free / 1024 ** 2)} MB is free.`);
    say('Loading the backup beside the current database.');
    // Only an interrupted restore leaves a database with this name. It was never in use.
    await sql(`DROP DATABASE IF EXISTS ${incoming} WITH (FORCE);\nCREATE DATABASE ${incoming} OWNER starter_install;\nCOMMENT ON DATABASE ${incoming} IS ${sqlText(manifest.databaseMarker)};\n`);
    const earlier = await keptDatabases(tools, store, untouched('The database refused a restore step.'));
    // Builds that wait for their place belong to a restore that ended right after its exchange. Without their database, they are left from a refused one.
    const leftovers = `for left in .incoming-*; do case " ${earlier.map(name => name.slice(previous.length)).join(' ')} " in *" \${left#.incoming-} "*) ;; *) rm -rf "$left" ;; esac; done; rm -rf .incoming`;
    let swapped = false;
    try {
      await load('database.dump', ['exec', '-T', 'database', 'pg_restore', '-U', 'starter_install', '--exit-on-error', '-d', incoming], 'PostgreSQL could not load the backup.');
      await load('catalogue-builds.tar', container('sh', '-ec', `cd ${builds}; ${leftovers}; mkdir .incoming; tar -xf - -C .incoming`), 'The catalogue builds could not be loaded.');
      say('Installing the restored store beside the current one.');
      await run(container('node', 'lifecycle.mjs', 'restore-check', manifest.createdAt, '--configuration', manifest.configuration),
        'The restored store did not pass the installation. The reason is printed above.');

      // The last point without a change. From here on, the command finishes.
      await safePoint(untouched);
      committed = true;
      const at = databaseTime(new Date()), kept = previous + at, stored = store.configuration ?? manifest.configuration;
      await run(container('sh', '-ec', `cd ${builds}; mv .incoming .incoming-${at}`), 'The catalogue builds could not be prepared.', { finish: true });
      if (running) try {
        serves = false;
        await run(['stop', 'application'], 'The shop could not be stopped.', { finish: true });
      } catch (error) { await startAgain(tools, store); throw error; }
      const jobs = (step, options) => run(container('node', 'lifecycle.mjs', step, ...step === 'restore-hold' ? [manifest.createdAt] : [], '--configuration', stored),
        'The recurring jobs of the previous database could not be changed.', { finish: true, ...options });
      // Whoever goes back to the previous database must not charge what the restored one has charged since.
      const before = existing && await jobs('restore-hold').catch(() => undefined);
      const result = await exchangeDatabases(tools, store, incoming, kept);
      if (result === 'unknown') throw refusal('starter_restore_incomplete', '/restore', 'The database stopped answering during the exchange.',
        `The shop is stopped. If a database named ${kept} exists, the restored one is in use, and that is the previous one.`,
        'Check Docker, then repeat the restore with the same file. If you do not repeat it, read `./lifecycle jobs`: the recurring jobs can be on hold.', again);
      if (result === 'refused') {
        if (existing && (!before || !await jobs('restore-put-back', { input: before }).then(() => true, () => false))) {
          // The step can have worked without its answer. Only the database knows.
          const held = await isHeld(tools, store, 'neutral_store');
          if (held === '1') say('The recurring jobs of this store are held now. See `./lifecycle jobs`.');
          else if (held !== '0') say('The database did not say whether the recurring jobs of this store are held. See `./lifecycle jobs`.');
        }
        if (running) await startAgain(tools, store);
        throw untouched('The databases could not be exchanged. Another program may still use the store database.');
      }
      swapped = true;
      next = { project: store.project, configuration: manifest.configuration, port };
      let previousOne = '';
      if (existing) {
        const held = await isHeld(tools, store, kept);
        previousOne = ` The previous one is kept as ${kept}.${held === '1' ? ''
          : ` ${held === '0' ? 'Its recurring jobs are not held.' : 'It did not say whether its recurring jobs are held.'} Do not start a store with it.`}`;
        next.back = `The restored database is in use.${previousOne}${earlier.length ? ` Earlier restores kept ${earlier.join(', ')}. Each one holds the orders from before its own restore.` : ''}`;
      }
      // Oldest first, so that every kept database gets its own builds after an unfinished restore too.
      await composeStep(tools, store, container('sh', '-ec', `${take}\ncd ${builds}\nfor left in .incoming-*; do take "\${left#.incoming-}"; done`),
        refusal('starter_restore_incomplete', '/restore', 'The database was exchanged, but the catalogue builds may not have been.',
          `The restored database is in use.${previousOne} The shop is stopped.`, 'Repeat the restore with the same file before you start the shop.', again), { finish: true });
      if (!existing) await run(administer, '', { finish: true, input: `DROP DATABASE ${kept}` }).catch(() => say(`The empty database ${kept} could not be removed. It holds no orders.`));
    } finally {
      if (!swapped) await composeStep(tools, store, administer, undefined, { finish: true, input: `DROP DATABASE IF EXISTS ${incoming} WITH (FORCE)` }).catch(() => {});
    }
  } finally { try { handoff?.cleanup(); } finally { await unlock(); } }

  const started = await startStore(tools, next);
  if (next.back) say(next.back);
  if (!started) throw refusal('starter_restore_start_failed', '/restore', 'The backup is restored and in use, but the store did not start.',
    'The start failed for the reason printed above.', `Correct that reason, then run \`${upCommand(next, next.configuration)}\`. Do not repeat the restore.`, 'Check a known order in the store.');
  say(`Restored ${basename(file)} into store ${next.project}. Its recurring jobs are held. Before anyone sends a parcel or releases them, follow “After a restore” in ${guide}.`);
}
