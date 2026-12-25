/** Generate the platform package's trust pins from the committed starter carrier inputs. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_GIT } from './system-git.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const carriers = join(root, 'examples/neutral-store/release-inputs');
const manifest = join(root, 'packages/platform/package.json');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const block = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu;
const RELEASE_INPUTS_PREFIX = 'examples/neutral-store/release-inputs/';
const EXTRACTOR_SCOPE = [
  'examples/neutral-store',
  'scripts/packages/pack-manifest-input.ts',
  'scripts/packages/package-manifest-policy.ts',
  'config/openlup-packages.json',
];

function sortPairs(pairs) {
  return pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function readBlobsBatch(oids) {
  if (!oids.length) return [];
  const batch = execFileSync(SYSTEM_GIT, ['cat-file', '--batch'], {
    cwd: root,
    input: `${oids.join('\n')}\n`,
    maxBuffer: 128 * 1024 * 1024,
  });
  const contents = [];
  let offset = 0;
  for (const expectedOid of oids) {
    const nl = batch.indexOf(10, offset);
    if (nl === -1) throw new Error(`Truncated git cat-file batch header for ${expectedOid}`);
    const header = batch.toString('utf8', offset, nl);
    const [oid, kind, rawSize, ...extra] = header.split(' ');
    const size = Number(rawSize);
    if (extra.length || oid !== expectedOid || kind !== 'blob' || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Unexpected git cat-file batch entry: ${header}`);
    }
    const start = nl + 1;
    const end = start + size;
    if (end >= batch.length || batch[end] !== 10) throw new Error(`Truncated git cat-file batch payload for ${oid}`);
    contents.push(batch.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== batch.length) throw new Error('Trailing bytes in git cat-file batch output');
  return contents;
}

function taggedExtractorDigest(tag) {
  const tree = execFileSync(SYSTEM_GIT, ['ls-tree', '-r', '-z', tag, '--', ...EXTRACTOR_SCOPE], { cwd: root, encoding: 'utf8' });
  const entries = [];
  for (const record of tree.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) throw new Error(`Malformed ls-tree record in ${tag}`);
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    if (path === 'examples/neutral-store/release-inputs' || path.startsWith(RELEASE_INPUTS_PREFIX)) continue;
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      throw new Error(`${tag} has non-regular starter entry ${path} (${mode} ${type})`);
    }
    entries.push({ path, mode, oid });
  }
  if (!entries.some(entry => entry.path === 'examples/neutral-store/extract.mjs')) {
    throw new Error(`${tag} is missing examples/neutral-store/extract.mjs`);
  }
  const contents = readBlobsBatch(entries.map(entry => entry.oid));
  const pairs = sortPairs(entries.map((entry, index) => [entry.path, entry.mode, sha256(contents[index])]));
  return sha256(JSON.stringify(pairs));
}

function workingTreeExtractorDigest() {
  const listed = execFileSync(SYSTEM_GIT, ['ls-files', '-z', '--', ...EXTRACTOR_SCOPE], { cwd: root, encoding: 'utf8' });
  const pairs = [];
  for (const path of listed.split('\0')) {
    if (!path || path === 'examples/neutral-store/release-inputs' || path.startsWith(RELEASE_INPUTS_PREFIX)) continue;
    const full = join(root, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Starter entry ${path} must be a regular non-symlink file`);
    }
    pairs.push([path, (stat.mode & 0o100) ? '100755' : '100644', sha256(readFileSync(full))]);
  }
  if (!pairs.some(([path]) => path === 'examples/neutral-store/extract.mjs')) {
    throw new Error('Working tree is missing examples/neutral-store/extract.mjs');
  }
  return sha256(JSON.stringify(sortPairs(pairs)));
}

const current = JSON.parse(readFileSync(manifest, 'utf8'));
const pins = {};
for (const tag of readdirSync(carriers).sort()) {
  const snapshot = readFileSync(join(carriers, tag, 'snapshot.json'));
  const { version } = JSON.parse(snapshot);
  if (tag !== `openlup-core-v${version}` || !/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`Invalid starter carrier ${tag}`);
  const tagged = Boolean(execFileSync(SYSTEM_GIT, ['tag', '--list', tag], { cwd: root, encoding: 'utf8' }).trim());
  const guide = tagged
    ? execFileSync(SYSTEM_GIT, ['show', `${tag}:examples/neutral-store/AGENTS.template.md`], { cwd: root, encoding: 'utf8' })
    : readFileSync(join(root, 'examples/neutral-store/AGENTS.template.md'), 'utf8');
  const rules = block.exec(guide)?.[0];
  if (!rules) throw new Error(`${tag} has no managed agent rules`);
  const extractor = tagged ? taggedExtractorDigest(tag) : workingTreeExtractorDigest();
  pins[version] = { snapshot: sha256(snapshot), rules: sha256(rules), extractor };
}
if (process.argv[2] === '--check') {
  if (JSON.stringify(current.openlupStarterSnapshots) !== JSON.stringify(pins))
    throw new Error('Refresh starter carrier digests with node scripts/packages/starter-carrier-digests.mjs');
} else {
  current.openlupStarterSnapshots = pins;
  writeFileSync(manifest, JSON.stringify(current, null, 2) + '\n');
}
