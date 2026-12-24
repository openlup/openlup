// Back up and restore the database of the bundled Compose store in this directory.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, relative, resolve, sep } from 'node:path';
import process, { env, umask } from 'node:process';
import { pipeline } from 'node:stream/promises';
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
const projectName = /^[a-z0-9][a-z0-9_-]*$/u;
const configurationName = /^[a-z0-9][a-z0-9_-]{0,63}$/iu;
const versionName = /^(\d+)\.(\d+)\.(\d+)(?:-[a-zA-Z0-9.-]+)?$/u;
const usage = { backup: './lifecycle backup [--stop]', restore: './lifecycle restore <file> [--from <store>]' };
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
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--database-url' || value.startsWith('--database-url=')) throw externalDatabase();
    if (command === 'backup' && value === '--stop' && !options.stop) options.stop = true;
    else if (command === 'restore' && value === '--from' && !options.from && projectName.test(argv[index + 1] ?? '')) options.from = argv[++index];
    else if (command === 'restore' && !value.startsWith('-') && !options.file) options.file = value;
    else throw invalidArguments(command);
  }
  if (command === 'restore' && !options.file) throw invalidArguments(command);
  return options;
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
  return { project, recorded, application, database: service('database'), image: config.services.database.image, configuration: option('--configuration'), port: option('--port'),
    volume: config.volumes?.database?.name ?? `${project}_database`,
    buildsVolume: config.volumes?.['catalogue-builds']?.name ?? `${project}_catalogue-builds`, compose };
}

async function backupDirectory({ root }) {
  const directory = resolve(root, '.context/backups');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  return directory;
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
  const source = spawn('tar', ['-xOf', file, member], { stdio: ['ignore', 'pipe', 'pipe'] });
  const target = spawn(executable, argv, { ...options, stdio: ['pipe', 'ignore', 'pipe'] });
  const results = await Promise.allSettled([finished(target, executable), finished(source, 'tar'), pipeline(source.stdout, target.stdin)]);
  const broken = results.find(result => result.status === 'rejected');
  if (broken) throw broken.reason;
}
async function memberDigest(file, member) {
  const source = spawn('tar', ['-xOf', file, member], { stdio: ['ignore', 'pipe', 'pipe'] });
  const hash = createHash('sha256');
  let bytes = 0;
  await Promise.all([finished(source, 'tar'), (async () => {
    for await (const chunk of source.stdout) { hash.update(chunk); bytes += chunk.length; }
  })()]);
  return { sha256: hash.digest('hex'), bytes };
}
function readManifest(file) {
  const read = spawnSync('tar', ['-xOf', file, 'manifest.json'], { encoding: 'utf8', maxBuffer: 65_536 });
  let manifest;
  try { manifest = JSON.parse(read.stdout); } catch { return; }
  const file_ = name => /^[a-f0-9]{64}$/u.test(manifest.files?.[name]?.sha256) && Number.isSafeInteger(manifest.files[name].bytes);
  if (read.status === 0 && manifest?.kind === kind && manifest.formatVersion === 1 && projectName.test(manifest.store)
    && configurationName.test(manifest.configuration) && versionName.test(manifest.openlupVersion)
    && Number.isSafeInteger(manifest.databaseBytes) && typeof manifest.databaseMarker === 'string'
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(manifest.createdAt) && members.every(file_)) return manifest;
}
async function verifyMembers(file, manifest) {
  for (const name of members) {
    const { sha256, bytes } = await memberDigest(file, name);
    if (sha256 !== manifest.files[name].sha256 || bytes !== manifest.files[name].bytes) throw new Error(`${name} differs`);
  }
}
const stamp = date => date.toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z');
const describe = ({ store, configuration, openlupVersion, createdAt }) =>
  `store ${store}, configuration ${configuration}, OpenLup ${openlupVersion}, ${createdAt}`;

export const backup = (argv, tools) => uninterrupted(() => writeBackup(argv, tools));
async function writeBackup(argv, tools) {
  const { stop } = parse('backup', argv);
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
    const directory = await backupDirectory(tools);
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

const previous = 'neutral_store_before_', exchangeName = 'starter_restore_exchange';
const databaseTime = date => stamp(date).replace('T', '_').replace('Z', '');
const exchange = ['exec', '-T', 'database', 'psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', `dbname=postgres application_name=${exchangeName}`];
/** `take <new> <time>` puts the builds in use aside and takes the new ones. It can run again after it stopped halfway, and does nothing after it is complete. */
const take = `take() {
  [ -e "$1" ] || return 0
  if [ ! -e ".before-$2" ]; then
    mkdir -p ".before-$2.part"
    for entry in *; do if [ -e "$entry" ]; then mv -- "$entry" ".before-$2.part/"; fi; done
    mv ".before-$2.part" ".before-$2"
  fi
  for entry in "$1"/*; do if [ -e "$entry" ]; then mv -- "$entry" .; fi; done
  rmdir "$1"
}`;
const inStore = database => ['exec', '-T', 'database', 'psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-U', 'starter_install', '-d', database];
const holdQuery = "SELECT count(*) FROM public.commerce_settings WHERE key = 'starter_jobs_hold'";
/** A script for a person. It puts the previous database and its builds back in use, and asks the database before each change. */
function wayBack({ project, image, buildsVolume, port }, configuration, at, backupAt) {
  const compose = `docker compose --project-name ${project}`, ask = `${compose} ${administer.join(' ')}`, asked = `${compose} ${inStore('neutral_store').join(' ')}`;
  const kept = previous + at, start = upCommand({ project, port }, configuration);
  return `#!/bin/sh
# Put ${kept} back in use, the database that a restore replaced.
set -eu
cd "$(dirname "$0")/../.."
progress=.context/backups/go-back-${at}.time
found=$(${ask} -c "SELECT count(*) FROM pg_database WHERE datname = '${kept}'") || {
  echo 'The database did not answer. Nothing was changed. Start the store with \`${start}\`, then run this file again.' >&2
  exit 1
}
if [ "$found" = 0 ] && [ ! -s $progress ]; then
  echo 'No database is named ${kept}, so there is nothing to put back. Nothing was changed. If the shop is stopped, start it with \`${start}\`.'
  exit 0
fi
trap '[ $? = 0 ] || echo "This is not finished, and the shop may be stopped. Correct the reason above, then run this file again." >&2' EXIT
[ "$found" = 0 ] || date -u +%Y%m%d_%H%M%S > $progress
aside=$(cat $progress)
${compose} stop application
[ "$found" = 0 ] || ${ask} -c BEGIN -c "ALTER DATABASE neutral_store RENAME TO ${previous}$aside" -c 'ALTER DATABASE ${kept} RENAME TO neutral_store' -c COMMIT
docker run --rm --network none --mount source=${buildsVolume},target=${builds} --workdir ${builds} --entrypoint sh ${image} -ec '${take}
take .incoming-${at} ${at}
take .before-${at} "$1"' sh "$aside"
held=$(${asked} -c "${holdQuery}")
if [ "$held" = 0 ]; then
  echo 'The previous database is in use, but the store is not started. Its recurring jobs are not held, so it could charge a renewal that the other database has charged already.'
  echo 'Run the statement of “Hold the jobs of your own database” in ${guide}. Its backup time is ${backupAt}. The command for it is:'
  echo '${asked}'
  exit 1
fi
${start}
rm $progress
`;
}
function occupied(port) {
  return new Promise(done => {
    const probe = createServer().once('error', error => done(error.code === 'EADDRINUSE')).listen(port, '127.0.0.1', () => probe.close(() => done(false)));
  });
}

export const restore = (argv, tools) => uninterrupted(() => loadBackup(argv, tools));
async function loadBackup(argv, tools) {
  const { file: given, from } = parse('restore', argv);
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
      volumeExists ? `The restore stopped before the change. The store still uses its previous database.${serves ? ' The shop still serves.' : running ? '' : ` The shop does not run. Start it with \`${start}\`.`}` : 'The restore stopped before the store was opened.',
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
    if (!store.database?.State.Running) await run(['up', '--wait', 'database'], 'The database did not start.');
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
    let swapped = false, back;
    try {
      await load('database.dump', ['exec', '-T', 'database', 'pg_restore', '-U', 'starter_install', '--exit-on-error', '-d', incoming], 'PostgreSQL could not load the backup.');
      await load('catalogue-builds.tar', container('sh', '-ec', `cd ${builds}; rm -rf .incoming; mkdir .incoming; tar -xf - -C .incoming`), 'The catalogue builds could not be loaded.');
      say('Installing the restored store beside the current one.');
      await run(container('node', 'lifecycle.mjs', 'restore-check', manifest.createdAt, '--configuration', manifest.configuration),
        'The restored store did not pass the installation. The reason is printed above.');

      // The last point without a change. From here on, the command finishes.
      await safePoint(untouched);
      committed = true;
      const at = databaseTime(new Date()), kept = previous + at, stored = store.configuration ?? manifest.configuration;
      if (existing) {
        // On disk before the change, because the terminal can be gone after it.
        back = resolve(await backupDirectory(tools), `go-back-${at}.sh`);
        await writeFile(back, wayBack({ ...store, port: store.port ?? port }, stored, at, manifest.createdAt), { mode: 0o600 });
      }
      if (running) try {
        serves = false;
        await run(['stop', 'application'], 'The shop could not be stopped.', { finish: true });
      } catch (error) { await startAgain(tools, store); throw error; }
      const jobs = (step, options) => run(container('node', 'lifecycle.mjs', step, ...step === 'restore-hold' ? [manifest.createdAt] : [], '--configuration', stored),
        'The recurring jobs of the previous database could not be changed.', { finish: true, ...options });
      const isHeld = database => composeStep(tools, store, inStore(database), undefined, { finish: true, input: holdQuery }).catch(() => 'unknown');
      // Whoever goes back to the previous database must not charge what the restored one has charged since.
      const before = existing && await jobs('restore-hold').catch(() => undefined);
      try {
        await run(exchange, 'The databases could not be exchanged. Another program may still use the store database.', { finish: true,
          input: `BEGIN;\nALTER DATABASE neutral_store RENAME TO ${kept};\nALTER DATABASE ${incoming} RENAME TO neutral_store;\nCOMMIT;\n` });
      } catch (error) {
        // The answer can get lost, and the exchange can still take effect later. End its session, then ask which database is in use.
        const [ended, exchanged] = (await composeStep(tools, store, administer, undefined, { finish: true,
          input: `SELECT coalesce(bool_and(pg_terminate_backend(pid, 10000)), true) FROM pg_stat_activity WHERE application_name = '${exchangeName}';
SELECT count(*) FROM pg_database WHERE datname = '${kept}';\n` }).catch(() => '')).split('\n');
        if (ended !== 't') {
          const goBack = back && `sh ${relative(tools.root, back)}`;
          back = undefined;
          throw refusal('starter_restore_incomplete', '/restore', 'The database stopped answering during the exchange.',
            `The shop is stopped. If a database named ${kept} exists, the restored one is in use, and that is the previous one.`,
            goBack ? `Check Docker and the database, then run \`${goBack}\`. It puts the previous database back if it was replaced.` : 'Check Docker and the database, then repeat the restore with the same file.', again);
        }
        if (exchanged === '0') {
          if (!before || !await jobs('restore-put-back', { input: before }).then(() => true, () => false)) {
            // The step can have worked without its answer. Only the database knows.
            const held = existing ? await isHeld('neutral_store') : '0';
            if (held === '1') say('The recurring jobs of this store are held now. See `./lifecycle jobs`.');
            else if (held !== '0') say('The database did not say whether the recurring jobs of this store are held. See `./lifecycle jobs`.');
          }
          if (running) await startAgain(tools, store);
          throw error;
        }
      }
      swapped = true;
      next = { project: store.project, configuration: manifest.configuration, port };
      if (back) {
        const goBack = `sh ${relative(tools.root, back)}`, held = await isHeld(kept);
        next.back = `The restored database is in use. The previous one is kept as ${kept}. To go back to it, run \`${goBack}\` here.${held === '1' ? ''
          : ` ${held === '0' ? 'Its recurring jobs are not held.' : 'It did not say whether its recurring jobs are held.'} That file does not start the store before they are.`}`;
        next.repair = `Run \`${goBack}\` to go back to the previous database. Then repeat the restore with the same file.`;
      }
      await composeStep(tools, store, container('sh', '-ec', `${take}\ncd ${builds}; if [ -e .incoming ]; then mv .incoming .incoming-${at}; fi; take .incoming-${at} ${at}`),
        refusal('starter_restore_incomplete', '/restore', 'The database was exchanged, but the catalogue builds were not.',
          `The restored database is in use. ${existing ? `The previous one is kept as ${kept}. ` : ''}The shop is stopped.`, next.repair ?? 'Repeat the restore with the same file.', again), { finish: true });
      if (!existing) await run(administer, '', { finish: true, input: `DROP DATABASE ${kept}` }).catch(() => say(`The empty database ${kept} could not be removed. It holds no orders.`));
    } finally {
      if (!swapped && back) await rm(back, { force: true });
      if (!swapped) await composeStep(tools, store, administer, undefined, { finish: true, input: `DROP DATABASE IF EXISTS ${incoming} WITH (FORCE)` }).catch(() => {});
    }
  } finally { try { handoff?.cleanup(); } finally { await unlock(); } }

  say('Starting the store.');
  // In a session of its own too. A lost terminal would end it with its first line.
  const child = spawn(process.execPath, [resolve(tools.root, 'lifecycle.mjs'), 'up', '--configuration', next.configuration], { cwd: tools.root, detached: true,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, COMPOSE_PROJECT_NAME: next.project, OPENLUP_STARTER_PORT: String(next.port) } });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => process.stderr.write(bytes));
  const started = await finished(child, 'up').then(() => true, () => false);
  if (next.back) say(next.back);
  if (!started) throw refusal('starter_restore_start_failed', '/restore', 'The backup is restored, but the store did not start.',
    'The restored database is in use and has passed the installation. The start failed for the reason printed above.',
    `Correct that reason, then run \`${upCommand(next, next.configuration)}\`. Do not repeat the restore.`, 'Check a known order in the store.');
  say(`Restored ${basename(file)} into store ${next.project}. Its recurring jobs are held. Before you accept sales or release them, follow “After a restore” in ${guide}.`);
}
