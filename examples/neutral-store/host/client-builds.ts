import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { digestStorefrontFiles, type StorefrontProofFile } from '@openlup/platform/lifecycle';
import { clientRefusal, clientServes, isWithin, matchesClientPrefix, ownedAssetPrefix, proofPath, type ClientUnit } from '../client-unit.mjs';
import { refusal } from '../shared/refusals.ts';

export const clientBuildHeader = 'x-openlup-client-build';
export type ClientBuild = { name: 'managed' | 'owned'; root: string; digest: string };

export function clientForPath(unit: ClientUnit | undefined, path: string): ClientBuild['name'] {
  return clientServes(unit, path) || (unit && matchesClientPrefix(path, ownedAssetPrefix)) ? 'owned' : 'managed';
}

export function proofClientForPath(client: ClientUnit, path: string) {
  try { return clientForPath(client, decodeURIComponent(new URL(path, 'http://localhost').pathname)); }
  catch { return undefined; }
}

export function assertSurfaceClients(proof: StorefrontProofFile, client: ClientUnit, recheck: string) {
  const routes = proof.routes?.surfaces ?? {};
  const declared = proof.host?.surfaceClients;
  const entry = declared && typeof declared === 'object' && !Array.isArray(declared) ? Object.entries(declared) : [];
  const refuse = (observed: string) => {
    throw refusal('starter_storefront_surface_client_mismatch', `${proofPath}#host.surfaceClients`, observed,
      'The proof surface must be served by its declared build.',
      'Align the surface route and host.client.paths, and set host.surfaceClients.<surface> to "owned" or "managed" for an explicit assignment.',
      recheck);
  };
  if ((declared !== undefined && (!declared || typeof declared !== 'object' || Array.isArray(declared)))
    || entry.some(([surface, name]) => !Object.hasOwn(routes, surface) || (name !== 'owned' && name !== 'managed')))
    refuse('The surface assignment must map declared surfaces to "owned" or "managed".');
  const assignments = new Map(entry);
  const expected = (surface: string) => assignments.get(surface) ?? (client.paths === 'all' ? 'owned' : 'managed');
  const paths = [...Object.entries(routes), ...Object.values(proof.routes?.selectionEntry ?? {}).map(path => ['cart', path] as const)];
  for (const [surface, path] of paths) {
    const actual = proofClientForPath(client, path);
    if (actual !== expected(surface)) refuse(`The ${surface} proof route ${path.split('?')[0]} resolves to ${actual ?? 'an invalid path'} with a proof assignment of ${String(expected(surface))}.`);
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
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][^\s/>]*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu;
  const attrs = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
  for (const tag of html.matchAll(tags)) {
    if (tag[1]?.toLowerCase() !== 'script') continue;
    const external = [...tag[0].slice(7, -1).matchAll(attrs)].some(([, key, quoted, single, bare]) =>
      key?.toLowerCase() === 'src' && Boolean((quoted ?? single ?? bare)?.trim()));
    if (!external) throw clientRefusal('starter_client_inline_script', `An inline script appears in ${index}.`,
      'The host uses a script policy that requires external JavaScript files.', 'Move the script into a JavaScript asset and load it with a src attribute.');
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
  }
  return builds;
}

export function clientAssetPath(path: string, directory: string, owned: boolean): string | undefined {
  const local = owned && matchesClientPrefix(path, ownedAssetPrefix) ? path.slice(ownedAssetPrefix.length) : path;
  const candidate = resolve(directory, `.${local || '/'}`);
  if (!isWithin(directory, candidate)) return;
  return extname(candidate) ? candidate : resolve(directory, 'index.html');
}
