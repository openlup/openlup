import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const applicationRoot = fileURLToPath(new URL('.', import.meta.url));
export const proofPath = 'owned/storefront-proof.json';
export const ownedAssetPrefix = '/_owned-client';
const unitPath = 'owned/client';
const segment = '[a-zA-Z0-9_-]+';
const prefixPattern = new RegExp(`^(/${segment})+$`, 'u');
const directoryPattern = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/u;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const command = value => typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f\x7f]/u.test(value);

export function clientRefusal(code, observed, cause, fix, recheck = 'Repeat the command after correcting the client configuration.') {
  return Object.assign(new Error(`${code}\nObserved: ${observed}\nCause: ${cause}\nFix: ${fix}\nRecheck: ${recheck}`),
    { code, observed, causeText: cause, fix, recheck });
}

function invalidClient(observed) {
  return clientRefusal('starter_client_declaration_invalid', observed, 'The starter needs one local, static client declaration.',
    `Set host.client in ${proofPath} to directory "owned/client", buildCommand, outputDirectory, paths ("all" or distinct path prefixes), and optional development { origin, command }.`);
}

export function readClientUnit(root = applicationRoot) {
  const path = resolve(root, proofPath);
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false })) return undefined;
    throw invalidClient(`${proofPath} cannot be read.`);
  }
  let proof;
  try { proof = JSON.parse(text); } catch {
    // The proof and fixture readers own errors for a file that cannot declare any client.
    return undefined;
  }
  const client = proof?.host?.client;
  if (client !== undefined && proof.formatVersion !== 1) throw invalidClient('The client declaration requires proof file formatVersion 1.');
  return parseClientUnit(client, root);
}

export function isWithin(root, path) {
  const local = relative(root, path);
  return local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local);
}

export function matchesClientPrefix(path, prefix) {
  return path === prefix || path.startsWith(prefix + '/');
}

export function clientServes(unit, path) {
  return unit?.paths === 'all' || Boolean(unit?.paths.some(prefix => matchesClientPrefix(path, prefix)));
}

function loopbackDevelopmentOrigin(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return Boolean(url && url.origin === value && url.protocol === 'http:' && url.port
    && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
}

export function parseClientUnit(value, root) {
  if (value === undefined) return undefined;
  if (!record(value) || ![unitPath, unitPath + '/'].includes(value.directory) || !command(value.buildCommand)
    || typeof value.outputDirectory !== 'string' || !directoryPattern.test(value.outputDirectory)
    || value.outputDirectory.split('/').some(part => ['.', '..', 'node_modules'].includes(part))) throw invalidClient('The client directory, output directory or build command is invalid.');
  const paths = value.paths;
  if (paths !== 'all' && (!Array.isArray(paths) || paths.length === 0 || paths.some(prefix =>
    typeof prefix !== 'string' || !prefixPattern.test(prefix)
    || ['/api', ownedAssetPrefix].some(reserved => matchesClientPrefix(prefix, reserved)))
    || new Set(paths).size !== paths.length)) throw invalidClient('The client paths are empty, malformed, reserved or repeated.');
  const development = value.development;
  if (development !== undefined && (!record(development) || !loopbackDevelopmentOrigin(development.origin)
    || !command(development.command))) throw invalidClient('The development server needs a canonical HTTP localhost, 127.0.0.1 or [::1] origin with an explicit port and a command.');
  const directory = resolve(root, unitPath);
  const output = resolve(directory, value.outputDirectory);
  const realRoot = realpathSync(root);
  for (const path of [directory, output]) {
    // Check an existing ancestor even when the final output has yet to be built.
    let ancestor = path;
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = resolve(ancestor, '..');
    let actual;
    try { actual = realpathSync(ancestor); } catch { /* An unresolved link cannot be used. */ }
    if (actual !== resolve(realRoot, relative(root, ancestor)))
      throw invalidClient('The client directory and output must use their declared locations inside the store.');
  }
  return { directory, output, outputPath: `${unitPath}/${value.outputDirectory}`, paths, buildCommand: value.buildCommand, development };
}

export function checkClientInstall(unit, install = false) {
  const installCommand = 'npm --prefix owned/client ci';
  function json(file) {
    try {
      const parsed = JSON.parse(readFileSync(resolve(unit.directory, file), 'utf8'));
      if (record(parsed)) return parsed;
    } catch { /* The same guidance applies to an unreadable or malformed file. */ }
    throw clientRefusal('starter_client_manifest_invalid', `${unitPath}/${file} must be a readable JSON object.`,
      'The client unit owns its package, lockfile and TypeScript project.',
      `Supply package.json, package-lock.json and tsconfig.json under ${unitPath}. Install with \`${installCommand}\`.`);
  }
  const manifest = json('package.json');
  const lock = json('package-lock.json');
  json('tsconfig.json');
  if (!record(lock.packages) || typeof manifest.scripts?.typecheck !== 'string')
    throw clientRefusal('starter_client_manifest_invalid', 'The lockfile package list or the unit typecheck script is missing.',
      'The starter delegates type-checking to the client and installs from its own npm lockfile.',
      `Write a typecheck script and regenerate the unit lockfile with npm. Install with \`${installCommand}\`.`);
  const lists = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  const dependencies = lists.flatMap(key => Object.entries(manifest[key] ?? {}));
  const namesOpenLup = name => typeof name === 'string' && /(?:^|\/|npm:)@openlup\//iu.test(name);
  if (namesOpenLup(manifest.name) || dependencies.some(([name, version]) => namesOpenLup(name) || namesOpenLup(version))
    || Object.entries(lock.packages).some(([path, item]) => namesOpenLup(path) || namesOpenLup(item?.name))) {
    throw clientRefusal('starter_client_platform_dependency', 'The client manifest or lockfile names an @openlup package.',
      'The client uses the single package set installed at the application root.',
      'Remove @openlup packages and aliases from the unit dependency lists, regenerate its lockfile and reinstall.');
  }
  if (install) return run(unit.directory, 'npm', ['ci']);
  if (dependencies.some(([name]) => !Object.hasOwn(manifest.optionalDependencies ?? {}, name)
    && !existsSync(resolve(unit.directory, 'node_modules', name)))
    || Object.keys(lock.packages).some(path => path && !lock.packages[path]?.optional && !existsSync(resolve(unit.directory, path)))) {
    throw clientRefusal('starter_client_dependencies_missing', 'The client unit is missing installed dependencies.',
      'The starter uses the unit lockfile to build the store client.',
      `Run \`${installCommand}\`.`);
  }
  return 0;
}

function run(cwd, executable, args, shell = false) {
  const result = spawnSync(executable, args, { cwd, stdio: 'inherit', shell,
    ...(shell ? { env: { ...env, PATH: [resolve(cwd, 'node_modules/.bin'), env.PATH].join(delimiter) } } : {}),
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function publishDeclarations(staging, output) {
  mkdirSync(output, { recursive: true });
  for (const entry of readdirSync(staging, { withFileTypes: true })) {
    const source = resolve(staging, entry.name);
    const target = resolve(output, entry.name);
    if (entry.isDirectory()) publishDeclarations(source, target);
    else renameSync(source, target);
  }
  rmdirSync(staging);
}

export function runClientTask(root, task, unit = readClientUnit(root)) {
  if (!unit) return 0;
  if (task === 'install') return checkClientInstall(unit, true);
  checkClientInstall(unit);
  const output = resolve(root, '.context/client-types');
  mkdirSync(dirname(output), { recursive: true });
  const staging = mkdtempSync(output + '-');
  const declarations = run(root, 'tsc', ['-p', 'tsconfig.client-types.json', '--outDir', staging, '--noEmitOnError']);
  if (declarations !== 0) {
    rmdirSync(staging);
    return declarations;
  }
  const registration = resolve(staging, 'owned/operation-types.d.ts');
  // Keep the import resolvable even when the optional registration has been removed.
  if (!existsSync(registration)) {
    mkdirSync(dirname(registration), { recursive: true });
    writeFileSync(registration, 'export {};\n');
  }
  // An isolated client sees the augmentation only when its declaration is reachable from transport.
  appendFileSync(resolve(staging, 'shared/operation-types.d.ts'), "\nimport type {} from '../owned/operation-types.js';\n");
  // Stage on the same filesystem and replace complete files while other client tasks read them.
  publishDeclarations(staging, output);
  if (task === 'typecheck') return run(unit.directory, 'npm', ['run', 'typecheck']);
  return run(unit.directory, unit.buildCommand, [], true);
}

function main([task, ...args]) {
  const root = applicationRoot;
  if (task === 'test') {
    // Match Node's default discovery with the independently tested unit excluded.
    const valueFlags = ['test-concurrency', 'test-name-pattern', 'test-skip-pattern', 'test-shard', 'test-timeout',
      'test-reporter', 'test-reporter-destination', 'test-global-setup', 'test-random-seed'];
    const options = Object.fromEntries(valueFlags.map(flag => [flag, { type: 'string', multiple: true }]));
    const { positionals } = parseArgs({ args, options, allowPositionals: true, strict: false });
    const files = positionals.length ? [] : globSync('**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}',
      { cwd: root, exclude: ['**/node_modules', 'owned/client', '.context'] });
    return run(root, process.execPath, ['--experimental-strip-types', '--test', ...args, ...files.sort()]);
  }
  if (task === 'build') {
    const unit = readClientUnit(root);
    if (unit) checkClientInstall(unit);
    // Keep building the managed fallback, including its provider module and the preview proofs.
    return run(root, 'vite', ['build', ...args]) || runClientTask(root, task, unit);
  }
  if (task === 'typecheck') return run(root, 'tsc', ['--noEmit', ...args]) || runClientTask(root, task);
  return runClientTask(root, task);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
