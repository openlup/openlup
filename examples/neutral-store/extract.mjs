import { chmod, copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readCurrentPackManifest } from '../../scripts/packages/pack-manifest-input.ts';

const releasedExtractionSchemaVersion = 2;
/** Run this file from an exact downloaded source archive, not from an installed package. */
const options = new Map();
const rawArgs = process.argv.slice(2);
const skeleton = rawArgs.includes('--skeleton');
const [directory, ...extra] = rawArgs.filter(arg => arg !== '--skeleton');
for (let i = 0; i < extra.length; i += 2) {
  const flag = extra[i], value = extra[i + 1];
  if (!['--mode', '--set-version', '--source-revision', '--manifest', '--lockfile', '--source', '--reason', '--provider-qualification'].includes(flag)
    || !value || value.startsWith('--') || options.has(flag)) throw new Error('starter_extract_arguments_invalid');
  options.set(flag, value);
}
const mode = options.get('--mode');
const qualification = options.has('--provider-qualification');
if (qualification && (mode !== 'candidate' || options.get('--provider-qualification') !== 'enabled')) {
  throw new Error('starter_provider_qualification_requires_candidate: Use --mode candidate --provider-qualification enabled.');
}
if (!directory || (extra.length && !['released', 'reconstructed', 'candidate', 'snapshot'].includes(mode))) throw new Error('starter_extract_requires_empty_directory');
const source = options.has('--source') ? resolve(options.get('--source')) : dirname(fileURLToPath(import.meta.url));
const target = resolve(directory);
if (target === source) throw new Error('starter_extract_independent_directory_required');
if (!skeleton) await mkdir(target, { recursive: true });
const entries = await readdir(target).catch(error => {
  if (skeleton && error.code === 'ENOENT') return [];
  throw error;
});
if (entries.length > 0) throw new Error('starter_extract_directory_not_empty');
const ownership = JSON.parse(await readFile(resolve(source, 'ownership.json'), 'utf8'));
const optionalFiles = ownership.providerQualification;
delete ownership.providerQualification;
if (qualification) {
  if (!Array.isArray(optionalFiles?.managed) || !optionalFiles.managed.length) throw new Error('starter_provider_qualification_missing: Use a source archive that includes provider qualification.');
  ownership.managed.push(...optionalFiles.managed);
}
const files = [...ownership.owned, ...ownership.managed];
if (new Set(files).size !== files.length) throw new Error('starter_ownership_duplicate');
if (ownership.sourceOnly.some(path => files.includes(path))) throw new Error('starter_ownership_scope_overlap');
const clientDirectory = ownership.ownedClient?.directory?.toLowerCase();
const clientOverlap = clientDirectory && files.find(path => {
  if (!validPath(path)) return false;
  const entry = path.toLowerCase();
  return entry.startsWith(clientDirectory) || clientDirectory.startsWith(entry + '/');
});
if (clientOverlap) throw new Error(`starter_owned_client_ownership_conflict: ${clientOverlap}. Remove it from the extraction inventory; the store supplies ${ownership.ownedClient.directory}.`);
const { managedEditRoutes } = ownership;
if (managedEditRoutes !== undefined && (managedEditRoutes === null || typeof managedEditRoutes !== 'object' || Array.isArray(managedEditRoutes))) {
  throw new Error('starter_managed_edit_routes_invalid');
}
const editRoutes = new Map(Object.entries(managedEditRoutes ?? {}));
for (const [path, destinations] of editRoutes) {
  if (!ownership.managed.includes(path) || !Array.isArray(destinations) || destinations.length === 0
    || destinations.some(destination => !ownership.owned.includes(destination))) {
    throw new Error(`starter_managed_edit_route_invalid: ${path}`);
  }
}
function managedHint(path) {
  const route = editRoutes.get(path);
  return route
    ? `Managed by OpenLup. Use ${route.join(' and ')} for catalogue definitions and rules.`
    : 'Managed by OpenLup. Use AGENTS.md to find the owned extension point.';
}
function managedHeader(path, hint, bytes) {
  if (/\.(?:[cm]?ts|[cm]?js)$/.test(path)) return [`// ${hint}`, 0];
  if (path === 'lifecycle' || /^\.(?:dockerignore|gitattributes|gitignore|npmrc)$|\.ya?ml$/.test(path)) {
    return [`# ${hint}`, 0];
  }
  if (path.endsWith('.md')) return [`<!-- ${hint} -->`, 0];
  if (path === 'Dockerfile' || path.endsWith('.html')) {
    const docker = path === 'Dockerfile';
    const firstLine = docker ? /^FROM [^\r\n]+\n/ : /^<!doctype html>\r?\n/i;
    const prefix = firstLine.exec(bytes.toString('latin1'));
    if (prefix) return [docker ? `# ${hint}` : `<!-- ${hint} -->`, prefix[0].length];
  }
  if (path.endsWith('.css') && bytes.subarray(0, 8).toString('latin1') !== '@charset') return [`/* ${hint} */`, 0];
  throw new Error(`starter_managed_format_unknown: ${path}`);
}
function validPath(path) {
  return typeof path === 'string' && !path.includes('\\') && !path.startsWith('/')
    && !path.split('/').some(part => part === '..' || part === '.' || part === '');
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const provenance = await json(resolve(source, 'starter-release.json'));
let identity;
let lockBytes;
const applicationPath = resolve(source, 'package.json');
const application = await json(applicationPath);
const indexed = ownership.managed.filter(path => typeof path === 'string' && path.endsWith('.json')).sort();
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
async function readManagedBytes(path, origin) {
  const bytes = await readFile(origin);
  if (!managedEditRoutes || !ownership.managed.includes(path) || path.endsWith('.json') || path.startsWith('templates/owned-client/')) {
    return bytes;
  }
  if (bytes.subarray(0, bom.length).equals(bom)) throw new Error(`starter_managed_file_bom: ${path}`);
  const [header, afterPrefix] = managedHeader(path, managedHint(path), bytes);
  const shebang = (path === 'lifecycle' || header.startsWith('//')) && bytes[0] === 35 && bytes[1] === 33;
  let afterShebang = 0;
  if (shebang && path === 'lifecycle') afterShebang = bytes.indexOf(10) + 1;
  else if (shebang) {
    // Match U+2028 and U+2029 as UTF-8 bytes to preserve the original offset.
    const terminator = /\r\n|[\r\n]|\xe2\x80[\xa8\xa9]/.exec(bytes.toString('latin1'));
    if (terminator) afterShebang = terminator.index + terminator[0].length;
  }
  const offset = shebang ? afterShebang || bytes.length : afterPrefix;
  const separator = shebang && afterShebang === 0 ? '\n' : '';
  const parts = [bytes.subarray(0, offset), Buffer.from(separator + header + '\n'), bytes.subarray(offset)];
  if (path === 'docs/ownership.md' && indexed.length) {
    const entries = indexed.map(file => `- \`${file}\` — ${managedHint(file)}`);
    const gap = bytes.at(-1) === 10 ? '\n' : '\n\n';
    parts.push(Buffer.from(`${gap}## Managed JSON files\n\n${entries.join('\n')}\n`));
  }
  return Buffer.concat(parts);
}
const relativeTarget = relative(process.cwd(), target);
const displayTarget = relativeTarget === '..' || relativeTarget.startsWith('..' + sep) ? target : (relativeTarget || '.');
if (skeleton) {
  if (mode || qualification) throw new Error('starter_extract_arguments_invalid');
  const { prepareSkeleton } = await import('./skeleton-extract.mjs');
  const { extractSkeleton, portRefusal } = await prepareSkeleton(source);
  if (portRefusal) {
    process.stderr.write(portRefusal);
    process.exit(2);
  }
  await extractSkeleton({
    target, provenance, application,
    readManagedFile: async (path, origin) => (await readManagedBytes(path, origin)).toString('utf8'),
  });
  console.log(`Created thin storefront skeleton: ${displayTarget}`);
  console.log('Read README.md before installing. Local candidates are not published releases.');
  process.exit(0);
}
const profile = application.providerQualification;
delete application.providerQualification;
if (qualification) {
  if (!profile?.dependencies || Object.keys(profile.dependencies).length !== 1 || !application.scripts?.['provider:qualify']) {
    throw new Error('starter_provider_qualification_missing: Use a source archive that includes provider qualification.');
  }
  Object.assign(application.dependencies, profile.dependencies);
} else if (profile) delete application.scripts['provider:qualify'];
if (mode) {
  const refuse = (code, detail = '') => { throw new Error(`starter_release_${code}${detail ? ': ' + detail : ''}`); };
  const version = options.get('--set-version'), revision = options.get('--source-revision');
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) refuse('set_version_required');
  if (!/^[a-f0-9]{40}$/.test(revision ?? '')) refuse('source_revision_required');
  if (!options.has('--manifest') || (mode !== 'snapshot' && !options.has('--lockfile'))) refuse('inputs_required');
  if (mode === 'reconstructed' && !options.get('--reason')?.trim()) refuse('reconstruction_reason_required');
  if (mode === 'released' && !(await readFile(resolve(source, 'extract.mjs'), 'utf8'))
    .includes(`const releasedExtractionSchemaVersion = ${releasedExtractionSchemaVersion};`)) refuse('reconstruction_required');
  const tree = resolve(source, '../..');
  let verification = 'supplied';
  try { await lstat(resolve(tree, '.git')); verification = 'verified'; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (verification === 'verified' && execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tree, encoding: 'utf8' }).trim() !== revision) refuse('source_revision_mismatch');
  const inventory = await json(resolve(tree, 'config/openlup-packages.json'));
  const expected = new Map();
  for (const item of inventory.packages.filter(item => item.publish)) {
    const pkg = await json(resolve(tree, item.directory, 'package.json'));
    if (pkg.name !== item.name || pkg.version !== version) refuse('source_package_version_mismatch', item.name);
    expected.set(pkg.name, null);
  }
  if (!expected.size) refuse('source_package_set_empty');
  const packs = (mode === 'candidate' || mode === 'snapshot') && readCurrentPackManifest(tree, options.get('--manifest'), revision);
  const manifest = await json(resolve(options.get('--manifest')));
  if (manifest.schemaVersion !== 2 || manifest.commit !== revision || !Array.isArray(manifest.packages)) refuse('manifest_identity_mismatch');
  const seen = new Set();
  for (const pkg of manifest.packages) {
    if (!expected.has(pkg.name)) refuse('manifest_package_extra', pkg.name);
    if (seen.has(pkg.name)) refuse('manifest_package_duplicate', pkg.name);
    if (pkg.version !== version || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity ?? '')) refuse('manifest_package_mismatch', pkg.name);
    expected.set(pkg.name, pkg.integrity);
    seen.add(pkg.name);
  }
  for (const name of expected.keys()) if (!seen.has(name)) refuse('manifest_package_missing', name);
  const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  for (const section of sections) {
    for (const name of Object.keys(application[section] ?? {})) if (name.startsWith('@openlup/')) {
      if (!expected.has(name)) refuse('application_package_extra', name);
      application[section][name] = version;
    }
  }
  if (mode !== 'snapshot') {
    lockBytes = await readFile(resolve(options.get('--lockfile')));
    const lock = JSON.parse(lockBytes);
    // npm 11 writes lockfileVersion 3 by default; older formats are not accepted.
    if (lock.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) refuse('lock_format_invalid');
    seen.clear();
    for (const path of Object.keys(lock.packages)) {
      if (path && (!validPath(path) || path.includes('%')
        || !/^(?:node_modules\/(?:@[^/@]+\/)?[^/@]+)(?:\/node_modules\/(?:@[^/@]+\/)?[^/@]+)*$/.test(path))) refuse('lock_path_invalid', path);
      if (seen.has(path.toLowerCase())) refuse('lock_path_duplicate', path);
      seen.add(path.toLowerCase());
    }
    if (!lock.packages['']) refuse('lock_root_mismatch', 'root');
    for (const key of ['name', 'version', ...sections]) {
      const canonical = value => JSON.stringify(value && typeof value === 'object' ? Object.entries(value).sort() : value);
      if (canonical(lock.packages[''][key]) !== canonical(application[key])) refuse('lock_root_mismatch', key);
    }
    if (qualification) {
      const [[name, version]] = Object.entries(profile.dependencies);
      const path = `node_modules/${name}`;
      const pinned = (await json(resolve(tree, 'package-lock.json'))).packages?.[path];
      const installed = lock.packages[path];
      if (!pinned || !installed || pinned.version !== version || installed.version !== version
        || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pinned.integrity ?? '')
        || installed.resolved !== pinned.resolved || installed.integrity !== pinned.integrity || installed.link) {
        refuse('provider_qualification_lock_mismatch', 'Use the SDK locked by this source revision');
      }
    }
    const allowed = new Set();
    for (const [name, integrity] of expected) {
      const path = `node_modules/${name}`, pkg = lock.packages[path];
      if (!pkg) refuse('lock_package_missing', name);
      if (pkg.version !== version || pkg.integrity !== integrity) refuse('lock_package_mismatch', name);
      if (pkg.resolved !== (packs ? `file:${packs.get(name).path}` : `https://registry.npmjs.org/${name}/-/${name.slice(9)}-${version}.tgz`)) refuse('lock_non_registry', name);
      allowed.add(path);
    }
    for (const [path, pkg] of Object.entries(lock.packages)) {
      if (!path) continue;
      if (packs && allowed.has(path) && !pkg.link) continue;
      let url, decoded;
      try { url = new URL(pkg.resolved); decoded = decodeURIComponent(pkg.resolved); } catch { refuse('lock_non_registry', path); }
      if (pkg.link || url.origin !== 'https://registry.npmjs.org' || url.username || url.password || url.search || url.hash) refuse('lock_non_registry', path);
      if (!allowed.has(path) && [path, pkg.name, pkg.resolved, decoded,
        ...sections.flatMap(section => Object.entries(pkg[section] ?? {}).flat())]
        .some(value => typeof value === 'string' && /@openlup\/|%40openlup/i.test(value))) refuse('lock_package_extra', path);
    }
  }
  identity = { schemaVersion: releasedExtractionSchemaVersion, mode, setVersion: version, sourceRevision: revision, sourceRevisionVerification: verification,
    ...(packs ? { verificationSource: 'candidate, local digest-verified' } : {}),
    ...(mode === 'reconstructed' ? { reason: options.get('--reason') } : {}),
    ...(lockBytes ? { lockfileSha256: hash(lockBytes) } : {}) };
}
for (const path of files) {
  const sourcePath = ownership.sourceMappings?.[path] ?? path;
  if (!validPath(path) || !validPath(sourcePath)) throw new Error('starter_ownership_path_invalid');
  const origin = resolve(source, sourcePath);
  const destination = resolve(target, path);
  // Archive inputs must be regular files through regular directories, not links out of the archive.
  let parent = dirname(origin);
  while (parent !== source && parent.startsWith(source + sep)) {
    if (!(await lstat(parent)).isDirectory()) throw new Error('starter_extract_directory_required');
    parent = dirname(parent);
  }
  const info = await lstat(origin);
  if (!info.isFile()) throw new Error('starter_extract_file_required');
  await mkdir(dirname(destination), { recursive: true });
  // Scaffold assets are copied verbatim into store-owned source.
  if (managedEditRoutes && ownership.managed.includes(path) && !path.endsWith('.json') && !path.startsWith('templates/owned-client/')) {
    await writeFile(destination, await readManagedBytes(path, origin));
  } else if (path === 'ownership.json' && optionalFiles) {
    await writeFile(destination, JSON.stringify(ownership, null, 2) + '\n');
  } else if (path === 'package.json' && profile && !mode) {
    await writeFile(destination, JSON.stringify(application, null, 2) + '\n');
  } else await copyFile(origin, destination);
  await chmod(destination, info.mode & 0o777);
}
// This is an independent application repository, not a worktree of the archive.
if (mode !== 'snapshot') execFileSync('git', ['init', '--initial-branch=main'], { cwd: target, stdio: 'ignore' });
if (mode) {
  await writeFile(resolve(target, 'package.json'), JSON.stringify(application, null, 2) + '\n');
  await writeFile(resolve(target, '.gitignore'), (await readFile(resolve(target, '.gitignore'), 'utf8')).replace(/^\/?package-lock\.json\r?\n/gm, ''));
  // Both are generated identities, excluded from upgrade snapshots; retain them in Git.
  if (mode !== 'snapshot') await writeFile(resolve(target, 'package-lock.json'), lockBytes);
  const content = [];
  for (const path of [...files].sort()) if (!['package-lock.json', '.starter-origin.json'].includes(path)) content.push([path, hash(await readFile(resolve(target, path)))]);
  identity.contentSha256 = hash(JSON.stringify(content));
}
await writeFile(resolve(target, '.starter-origin.json'), JSON.stringify(identity ?? {
  schemaVersion: 1, kind: provenance.kind, setVersion: provenance.setVersion,
  sourceRevision: provenance.sourceRevision,
}, null, 2) + '\n');
if (mode && mode !== 'snapshot') {
  execFileSync('git', ['add', '.'], { cwd: target, stdio: 'pipe' });
  execFileSync('git', ['add', '--force', 'package-lock.json', '.starter-origin.json'], { cwd: target, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Starter extraction', '-c', 'user.email=starter@localhost', '-c', 'commit.gpgsign=false',
    'commit', '-m', `Extract ${mode} starter ${identity.setVersion}`], { cwd: target, stdio: 'pipe' });
}
process.stdout.write(`Created independent application: ${displayTarget}\n`);
process.stdout.write(mode ? 'Read README.md before installing. Artifact qualification requires separate evidence.\n'
  : 'Read README.md before installing. Local candidates are not published releases.\n');
