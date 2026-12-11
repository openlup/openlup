import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { digestStorefrontFiles, type StorefrontProofFile } from '@openlup/platform/lifecycle';
import { clientRefusal, clientServes, isWithin, matchesClientPrefix, ownedAssetPrefix, proofPath, type ClientUnit } from '../client-unit.mjs';
import { refusal } from '../shared/refusals.ts';

export const clientBuildHeader = 'x-openlup-client-build';
export type ClientBuild = { name: 'managed' | 'owned' | 'ownedServer'; root: string; digest: string };

export function clientForPath(unit: ClientUnit | undefined, path: string): ClientBuild['name'] {
  return clientServes(unit, path) || (unit && matchesClientPrefix(path, ownedAssetPrefix)) ? 'owned' : 'managed';
}

export function proofClientForPath(client: ClientUnit | undefined, path: string) {
  try { return clientForPath(client, decodeURIComponent(new URL(path, 'http://localhost').pathname)); }
  catch { return undefined; }
}

export function surfaceClient(proof: StorefrontProofFile, client: ClientUnit | undefined, surface: string): ClientBuild['name'] {
  const assignments = proof.host?.surfaceClients;
  const assigned = assignments && typeof assignments === 'object' && Object.hasOwn(assignments, surface)
    ? (assignments as Record<string, unknown>)[surface] : undefined;
  return assigned === 'owned' || assigned === 'managed' ? assigned : client?.paths === 'all' ? 'owned' : 'managed';
}

export function assertSurfaceClients(proof: StorefrontProofFile, client: ClientUnit | undefined, recheck: string) {
  const routes = proof.routes?.surfaces ?? {};
  const selections = proof.routes?.selectionEntry ?? {};
  const refuseSurface = (observed: string) => {
    throw refusal('starter_storefront_surface_client_mismatch', `${proofPath}#host.surfaceClients`, observed,
      'The proof surface must be served by its declared build.',
      'Align the surface route and host.client.paths, and set host.surfaceClients.<surface> to "owned" or "managed" for an explicit assignment.',
      recheck);
  };
  const declared = proof.host?.surfaceClients;
  const surfaces = declared && typeof declared === 'object' && !Array.isArray(declared) ? Object.entries(declared) : [];
  if ((declared !== undefined && (!declared || typeof declared !== 'object' || Array.isArray(declared)))
    || surfaces.some(([surface, name]) => !Object.hasOwn(routes, surface) || (name !== 'owned' && name !== 'managed')))
    refuseSurface('The surface assignment must map declared surfaces to "owned" or "managed".');

  const refuseSelection = (observed: string) => {
    throw refusal('starter_storefront_surface_client_mismatch', `${proofPath}#host.selectionEntryClients`, observed,
      'The selection entry must be served by its assigned client build.',
      'Assign declared modes to the build serving their entry routes. For "owned", declare host.client and align its paths with the entry route.',
      recheck);
  };
  const entryClients = proof.host?.selectionEntryClients;
  const entries = entryClients && typeof entryClients === 'object' && !Array.isArray(entryClients) ? Object.entries(entryClients) : [];
  if (entryClients !== undefined && (!entryClients || typeof entryClients !== 'object' || Array.isArray(entryClients)))
    refuseSelection('The selection entry assignment must be an object.');
  for (const [mode, name] of entries) {
    if (!Object.hasOwn(selections, mode) || (name !== 'owned' && name !== 'managed'))
      refuseSelection(`The selection entry assignment names an undeclared route or invalid assignment for ${JSON.stringify(mode)}.`);
  }
  const selectionClients = new Map<string, ClientBuild['name']>(entries);
  const check = (label: string, path: string, expected: ClientBuild['name'], refuse: (message: string) => void) => {
    const actual = proofClientForPath(client, path);
    if (actual !== expected) refuse(`The ${label} proof route ${path.split('?')[0]} resolves to ${actual ?? 'an invalid path'} with a proof assignment of ${expected}.`);
  };
  for (const [surface, path] of Object.entries(routes)) {
    if (client || Object.hasOwn(declared ?? {}, surface))
      check(surface, path, surfaceClient(proof, client, surface), refuseSurface);
  }
  for (const [mode, path] of Object.entries(selections)) {
    const assigned = selectionClients.get(mode);
    if (assigned) check(`selection entry for ${mode}`, path, assigned, refuseSelection);
    else if (client) check('cart', path, surfaceClient(proof, client, 'cart'), refuseSurface);
  }
}

async function buildFiles(root: string, directory: string, strict: boolean): Promise<{ path: string; bytes: Buffer }[]> {
  const files: { path: string; bytes: Buffer }[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await buildFiles(root, file, strict));
    else if (entry.isFile()) files.push({ path: relative(root, file).split(sep).join('/'), bytes: await readFile(file) });
    else if (strict) throw invalidBuild(root);
  }
  return files;
}

function invalidBuild(root: string) {
  return clientRefusal('starter_static_root_invalid', `The build at ${root} needs a readable index.html and assets inside its root.`,
    'The host serves a static client build.', 'Build the client and point the declaration or --static-root at its output directory.');
}

export async function inspectClientBuild(root: string, name: ClientBuild['name'], required = false, regular = required): Promise<ClientBuild | undefined> {
  const directory = await realpath(root).catch(() => undefined);
  if (!directory || !(await lstat(directory)).isDirectory()) {
    if (required) throw invalidBuild(root);
    return undefined;
  }
  const index = resolve(directory, 'index.html');
  const target = await realpath(index).catch(() => undefined);
  if (!target || !isWithin(directory, target) || !(await stat(target)).isFile()) {
    if (required) throw invalidBuild(root);
    return undefined;
  }
  const html = await readFile(target, 'utf8');
  // Quoted values and comments cannot supply a script tag or a src attribute.
  const tags = /<!--[\s\S]*?(?:-->|$)|(<script\b(?:[^"'<>]|"[^"]*"|'[^']*')*>)[\s\S]*?(?:<\/script\b[^>]*>|$)/giu;
  const attrs = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
  for (const tag of html.matchAll(tags)) {
    const open = tag[1];
    if (!open) continue;
    const tagAttrs = [...open.slice(7, -1).matchAll(attrs)];
    const external = tagAttrs.some(([, key, quoted, single, bare]) =>
      key?.toLowerCase() === 'src' && Boolean((quoted ?? single ?? bare)?.trim()));
    const scriptType = tagAttrs.find(([, key]) => key?.toLowerCase() === 'type');
    const mime = (scriptType?.[2] ?? scriptType?.[3] ?? scriptType?.[4] ?? '').trim().toLowerCase();
    if (!external && mime !== 'application/json' && mime !== 'application/ld+json') {
      throw clientRefusal('starter_client_inline_script', `An inline script appears in ${index}.`,
        'The host uses a script policy that requires external JavaScript files.', 'Move the script into a JavaScript asset and load it with a src attribute.');
    }
  }
  const files = await buildFiles(directory, directory, regular);
  return { name, root: directory, digest: await digestStorefrontFiles(files) };
}

export async function inspectClientBuilds(managed: string, unit?: ClientUnit, supplied?: string): Promise<ClientBuild[]> {
  if (supplied) return [(await inspectClientBuild(supplied, 'managed', true, false))!];
  const builds: ClientBuild[] = [];
  if (unit?.paths !== 'all') {
    const build = await inspectClientBuild(managed, 'managed', Boolean(unit));
    if (build) builds.push(build);
  }
  if (unit) {
    if (unit.paths !== 'all') {
      const assets = await readdir(managed, { recursive: true, withFileTypes: true });
      const prefixes = [...unit.paths, ownedAssetPrefix];
      const collision = assets.find(entry => !entry.isDirectory() && prefixes.some(prefix =>
        matchesClientPrefix('/' + relative(managed, join(entry.parentPath, entry.name)).split(sep).join('/'), prefix)));
      if (collision) throw clientRefusal('starter_client_path_collision', `A client prefix covers the managed asset ${collision.name}.`,
        'A path prefix must keep the managed client assets reachable.', 'Choose prefixes outside the managed asset paths.');
    }
    builds.push((await inspectClientBuild(unit.output, 'owned', true))!);
    const serverDirectory = await realpath(resolve(unit.directory, 'dist-server')).catch(() => undefined);
    if (serverDirectory && (await lstat(serverDirectory)).isDirectory() && isWithin(unit.directory, serverDirectory)) {
      const serverFiles = await buildFiles(serverDirectory, serverDirectory, true);
      builds.push({ name: 'ownedServer', root: serverDirectory, digest: await digestStorefrontFiles(serverFiles) });
    }
  }
  return builds;
}

export function clientAssetCandidate(path: string, directory: string, owned: boolean): string | undefined {
  const local = owned && matchesClientPrefix(path, ownedAssetPrefix) ? path.slice(ownedAssetPrefix.length) : path;
  const candidate = resolve(directory, `.${local || '/'}`);
  if (!isWithin(directory, candidate)) return;
  return candidate;
}

export function clientAssetPath(path: string, directory: string, owned: boolean): string | undefined {
  const candidate = clientAssetCandidate(path, directory, owned);
  if (candidate === undefined) return;
  return extname(candidate) ? candidate : resolve(directory, 'index.html');
}

const FIXTURE_BUILD_FILES = [
  'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.client-types.json',
  'tsconfig.installation.json', 'vite.config.ts', 'playwright.config.ts',
  'playwright.fixture.config.ts', 'index.html', 'client-unit.mjs', 'lifecycle.mjs',
] as const;
const FIXTURE_BUILD_DIRS = ['_managed', 'client', 'shared', 'owned', 'host', 'fixture-browser', 'public'] as const;

export function fixtureBuildInputDigest(
  rootDir: string,
  proof?: { host?: { client?: { outputDirectory?: string } } },
): string {
  const hash = createHash('sha256');
  const clientDir = resolve(rootDir, 'owned/client');
  const customOut = proof?.host?.client?.outputDirectory;
  const resolvedCustomOut = customOut ? resolve(clientDir, customOut) : undefined;
  const excludedOutputDir = resolvedCustomOut && isWithin(clientDir, resolvedCustomOut) && resolvedCustomOut !== clientDir
    ? resolvedCustomOut : undefined;
  const hashFile = (file: string) => {
    if (!existsSync(file) || !lstatSync(file).isFile()) return;
    hash.update(relative(rootDir, file).split(sep).join('/'));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  };
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-server') continue;
      const full = join(dir, entry.name);
      if (excludedOutputDir && resolve(full) === excludedOutputDir) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) hashFile(full);
    }
  };
  for (const file of FIXTURE_BUILD_FILES) hashFile(join(rootDir, file));
  for (const dir of FIXTURE_BUILD_DIRS) walk(join(rootDir, dir));
  return hash.digest('hex');
}

export function fixtureBuildOutputsPresent(
  rootDir: string,
  proof?: { host?: { client?: { paths?: unknown; outputDirectory?: string } } },
): boolean {
  const client = proof?.host?.client;
  if ((!client || client.paths !== 'all') && !existsSync(join(rootDir, 'dist/index.html'))) return false;
  if (!existsSync(join(rootDir, '.context/fixture-browser/fixture-payment-element.js'))) return false;
  if (client?.outputDirectory && !existsSync(join(rootDir, 'owned/client', client.outputDirectory, 'index.html'))) return false;
  return true;
}
