import { spawnSync } from 'node:child_process';
import { accessSync, appendFileSync, constants, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const managedRoot = dirname(fileURLToPath(import.meta.url));
export const applicationRoot = basename(managedRoot) === '_managed' ? dirname(managedRoot) : managedRoot;
export const proofPath = 'owned/storefront-proof.json';
export const ownedAssetPrefix = '/_owned-client';
const unitPath = 'owned/client';
const ssrEntrySource = ['src', 'entry-server.tsx'].join('/');
const segment = '[a-zA-Z0-9_-]+';
const prefixPattern = new RegExp(`^(/${segment})+$`, 'u');
const directoryPattern = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/u;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const command = value => typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f\x7f]/u.test(value);

export function clientRefusal(code, observed, cause, fix, recheck = 'Repeat the command after correcting the client configuration.') {
  return Object.assign(new Error(`${code}\nObserved: ${observed}\nCause: ${cause}\nFix: ${fix}\nRecheck: ${recheck}`),
    { code, observed, causeText: cause, fix, recheck });
}

function invalidClient(observed, fix = `Set host.client in ${proofPath} to directory "owned/client", buildCommand, outputDirectory, paths ("all" or distinct path prefixes), and optional development { origin, command }.`) {
  return clientRefusal('starter_client_declaration_invalid', observed, 'The starter needs one local, static client declaration.',
    fix);
}

export function readClientUnit(root = applicationRoot) {
  return readDeclaration(root, false);
}

function readDeclaration(root, applicationOnly) {
  const path = resolve(root, proofPath);
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) {
    if (applicationOnly) return undefined;
    if (error.code === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false })) return undefined;
    throw invalidClient(`${proofPath} cannot be read.`);
  }
  let proof;
  try { proof = JSON.parse(text); } catch {
    // The proof and fixture readers own errors for a file that cannot declare any client.
    return undefined;
  }
  const client = proof?.host?.client;
  if (applicationOnly && client?.dependencyMode === undefined) return undefined;
  if (client !== undefined && proof.formatVersion !== 1) throw invalidClient('The client declaration requires proof file formatVersion 1.');
  return parseClientUnit(client, root);
}

export function isWithin(root, path) {
  const local = relative(root, path);
  return local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local);
}

// Keep self-contained: pre-install lifecycle and isolated test-discovery copy client-unit.mjs without shared/. Keep aligned with shared/routes.ts exactClientPrefixes().
const exactClientPaths = new Set(['/', '/pl', '/account', '/konto']);
export function matchesClientPrefix(path, prefix) {
  const clean = path.length > 1 ? path.replace(/\/+$/u, '') : path;
  if (exactClientPaths.has(prefix)) return clean === prefix;
  return clean === prefix || clean.startsWith(prefix + '/');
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
    typeof prefix !== 'string' || (prefix !== '/' && !prefixPattern.test(prefix))
    || ['/api', ownedAssetPrefix].some(reserved => matchesClientPrefix(prefix, reserved)))
    || new Set(paths).size !== paths.length)) throw invalidClient('The client paths are empty, malformed, reserved or repeated.');
  const development = value.development;
  if (development !== undefined && (!record(development) || !loopbackDevelopmentOrigin(development.origin)
    || !command(development.command))) throw invalidClient('The development server needs a canonical HTTP localhost, 127.0.0.1 or [::1] origin with an explicit port and a command.');
  const { dependencyMode } = value;
  if (dependencyMode !== undefined && (dependencyMode !== 'application' || value.buildCommand !== 'vite build'
    || (development && development.command !== 'vite'))) throw invalidClient('The dependency mode or its Vite commands are invalid.',
    'Set dependencyMode to "application" with buildCommand "vite build" and optional development command "vite", or omit dependencyMode for an isolated install.');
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
  return { directory, output, outputPath: `${unitPath}/${value.outputDirectory}`, paths, buildCommand: value.buildCommand, development,
    ...(dependencyMode === 'application' ? { dependencyMode } : {}) };
}

function readableFile(root, path) {
  const actual = realpathSync(path);
  if (!isWithin(root, actual) || !statSync(actual).isFile()) throw new Error('Expected a local regular file.');
  accessSync(actual, constants.R_OK);
  return actual;
}

function applicationManifestRefusal(observed) {
  return clientRefusal('starter_client_manifest_invalid', observed,
    'Application mode uses the root npm install and the owned TypeScript project.',
    'Keep a readable owned/client/tsconfig.json and remove unit npm files and local node_modules, or omit dependencyMode and supply a complete isolated recipe.');
}

function localInstall(unit) {
  for (const file of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json']) {
    if (lstatSync(resolve(unit.directory, file), { throwIfNoEntry: false })) return true;
  }
  const owned = dirname(resolve(unit.directory));
  if (lstatSync(resolve(owned, 'node_modules'), { throwIfNoEntry: false })) return true;
  const directories = [unit.directory];
  for (const directory of directories) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules') return true;
      if (entry.isDirectory()) directories.push(resolve(directory, entry.name));
    }
  }
  return false;
}

export function admitApplicationClient(root, unit) {
  if (unit?.dependencyMode !== 'application') return undefined;
  try { readableFile(realpathSync(unit.directory), resolve(unit.directory, 'tsconfig.json')); }
  catch { throw applicationManifestRefusal('The unit needs a readable owned TypeScript project.'); }
  if (localInstall(unit)) throw applicationManifestRefusal('The unit has npm recipe files or a local node_modules entry.');

  const lockRefusal = observed => clientRefusal('starter_client_dependencies_missing', observed,
    'Application mode requires the client dependencies in the root npm lockfile.',
    'Run `npm install` at the application root and commit the lockfile.');
  let locked;
  try { locked = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'))?.packages; }
  catch { /* Missing and unreadable locks have the same repair step. */ }
  if (!record(locked)) throw lockRefusal('The root package-lock.json has no readable packages list.');

  const hasServerEntry = existsSync(resolve(unit.directory, ssrEntrySource));
  let required = 'node_modules and package.json';
  try {
    const modules = resolve(realpathSync(root), 'node_modules');
    if (realpathSync(modules) !== modules) throw new Error('Expected the application install.');
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    const pins = { ...(record(pkg.dependencies) ? pkg.dependencies : {}), ...(record(pkg.devDependencies) ? pkg.devDependencies : {}) };
    const resolveFromUnit = createRequire(resolve(unit.directory, 'package.json')).resolve;
    function installed(name) {
      required = name;
      if (!record(locked[`node_modules/${name}`]))
        throw lockRefusal(`The root package-lock.json is missing node_modules/${name}.`);
      const directory = realpathSync(resolve(modules, name));
      if (!isWithin(modules, directory)) throw new Error('Expected the package inside the application install.');
      const metadata = JSON.parse(readFileSync(readableFile(directory, resolve(directory, 'package.json')), 'utf8'));
      if (metadata.name !== name || typeof pins?.[name] !== 'string'
        || metadata.version !== pins[name]) throw new Error('Expected the package pinned by the application.');
      return { directory, metadata };
    }
    for (const [name, entries] of [
      ['react', ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime']],
      ['react-dom', hasServerEntry ? ['react-dom', 'react-dom/client', 'react-dom/server'] : ['react-dom', 'react-dom/client']],
    ]) {
      const { directory } = installed(name);
      for (const entry of entries) {
        required = entry;
        readableFile(directory, resolveFromUnit(entry));
      }
    }
    for (const name of ['@types/react', '@types/react-dom']) {
      const { directory, metadata } = installed(name);
      readableFile(directory, resolve(directory, metadata.types));
      const entries = name === '@types/react' ? ['jsx-runtime', 'jsx-dev-runtime'] : hasServerEntry ? ['client', 'server'] : ['client'];
      for (const entry of entries) readableFile(directory, resolve(directory, entry + '.d.ts'));
    }
    const typescript = installed('typescript');
    const tsc = readableFile(typescript.directory, resolve(typescript.directory, typescript.metadata.bin.tsc));
    const vitePackage = installed('vite');
    const vite = readableFile(vitePackage.directory, resolve(vitePackage.directory, vitePackage.metadata.bin.vite));
    const viteModule = readableFile(vitePackage.directory, resolveFromUnit('vite'));
    return { tsc, vite, viteModule };
  } catch (error) {
    if (error.code === 'starter_client_dependencies_missing') throw error;
    throw clientRefusal('starter_client_dependencies_missing', `Cannot resolve ${required} from the application install.`,
      'Application mode requires the pinned root packages and tool entry points.', 'Run `npm ci` at the application root.');
  }
}

export function checkClientInstall(unit, install = false) {
  const root = dirname(dirname(resolve(unit.directory)));
  if (admitApplicationClient(root, unit)) return 0;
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
  const tools = admitApplicationClient(root, unit);
  if (!tools) checkClientInstall(unit);
  return compileClient(root, task, unit, tools);
}

function compileClient(root, task, unit, tools) {
  const output = resolve(root, '.context/client-types');
  mkdirSync(dirname(output), { recursive: true });
  const staging = mkdtempSync(output + '-');
  const args = ['-p', 'tsconfig.client-types.json', '--outDir', staging, '--noEmitOnError'];
  const declarations = tools ? run(root, process.execPath, [tools.tsc, ...args]) : run(root, 'tsc', args);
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
  const isManagedLayout = existsSync(resolve(staging, '_managed/shared/operation-types.d.ts'));
  const opTypesDecl = isManagedLayout
    ? resolve(staging, '_managed/shared/operation-types.d.ts')
    : resolve(staging, 'shared/operation-types.d.ts');
  const opImport = isManagedLayout ? '../../owned/host-mount.js' : '../owned/operation-types.js';
  appendFileSync(opTypesDecl, `\nimport type {} from '${opImport}';\n`);
  // Stage on the same filesystem and replace complete files while other client tasks read them.
  publishDeclarations(staging, output);
  if (tools) {
    if (task === 'typecheck') return run(root, process.execPath, [tools.tsc, '-p', unitPath + '/tsconfig.json', '--noEmit']);
    const clientStatus = run(unit.directory, process.execPath, [tools.vite, 'build', '--configLoader', 'runner']);
    if (clientStatus !== 0 || !existsSync(resolve(unit.directory, ssrEntrySource))) return clientStatus;
    return run(unit.directory, process.execPath, [tools.vite, 'build', '--configLoader', 'runner', '--ssr', ssrEntrySource, '--outDir', 'dist-server']);
  }
  if (task === 'typecheck') return run(unit.directory, 'npm', ['run', 'typecheck']);
  const buildStatus = run(unit.directory, unit.buildCommand, [], true);
  if (buildStatus !== 0 || !existsSync(resolve(unit.directory, ssrEntrySource))) return buildStatus;
  return run(unit.directory, 'npx', ['--no', '--', 'vite', 'build', '--ssr', ssrEntrySource, '--outDir', 'dist-server']);
}

function main([task, ...args]) {
  const root = applicationRoot;
  if (task === 'test') {
    // Match Node's default discovery without the client unit and recipe suites, which have their own runners.
    const extension = /\.[cm]?[jt]s$/;
    // Only a script name selects tests, because Node has many options whose value is a separate word.
    // These options can take a script name as their value.
    const scriptFlags = { import: {}, require: { short: 'r' }, loader: {}, 'experimental-loader': {}, 'test-global-setup': {}, 'test-reporter': {},
      'test-reporter-destination': {}, 'test-rerun-failures': {}, 'test-name-pattern': {}, 'test-skip-pattern': {},
      'test-coverage-include': {}, 'test-coverage-exclude': {}, 'watch-path': {} };
    const options = Object.fromEntries(Object.entries(scriptFlags).map(([flag, short]) => [flag, { type: 'string', multiple: true, ...short }]));
    const selected = parseArgs({ args, options, allowPositionals: true, strict: false }).positionals
      .some(value => extension.test(value) || globSync(value, { cwd: root }).some(file => extension.test(file)));
    const files = selected ? [] : globSync('**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}',
      { cwd: root, exclude: ['**/node_modules', 'owned/client', 'owned/adapters/*/*/tests', '.context'] });
    if (!selected && !files.length) {
      // Without files Node would discover tests itself, including the excluded suites. An empty program still checks the options.
      const status = args.length ? run(root, process.execPath, [...args, '--eval', '']) : 0;
      if (status === 0) process.stdout.write('No application tests found.\n');
      return status;
    }
    return run(root, process.execPath, ['--experimental-strip-types', '--test', ...args, ...files.sort()]);
  }
  if (['build', 'build:fixture', 'typecheck'].includes(task)) {
    // Keep legacy type-check and fixture build ordering for stores without an explicit mode.
    const unit = task === 'build' ? readClientUnit(root) : readDeclaration(root, true);
    const tools = admitApplicationClient(root, unit);
    if (task === 'build' && unit && !tools) checkClientInstall(unit);
    // Keep building the managed fallback, including its provider module and the preview proofs.
    const typecheck = task === 'typecheck';
    const fixture = task === 'build:fixture';
    const viteConfigArgs = managedRoot !== root ? ['--config', resolve(managedRoot, 'vite.config.ts')] : [];
    const managedArgs = typecheck ? ['--noEmit', ...args] : ['build', ...viteConfigArgs, ...(fixture ? ['--mode', 'fixture'] : []), ...args];
    const status = tools ? run(root, process.execPath, typecheck
      ? [tools.tsc, ...managedArgs] : [tools.vite, ...managedArgs, '--configLoader', 'runner'])
      : run(root, typecheck ? 'tsc' : 'vite', managedArgs);
    if (status || fixture) return status;
    return tools ? compileClient(root, task, unit, tools) : runClientTask(root, task, unit);
  }
  return runClientTask(root, task);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
