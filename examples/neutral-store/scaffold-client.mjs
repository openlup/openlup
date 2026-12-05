import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clientRefusal, proofPath } from './client-unit.mjs';

const directory = 'owned/client';
const template = 'templates/owned-client';
const usage = './lifecycle scaffold client';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';
const entry = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
const refusal = (code, path, observed, cause, fix) => Object.assign(clientRefusal(code, observed, cause, fix,
  `Run \`${usage} --list --json\` to inspect the available blocks.`), { path });

export async function scaffoldClient(root, argv) {
  const [target, ...flags] = argv;
  const list = flags.length === 2 && flags.includes('--list') && flags.includes('--json');
  if (target === 'client' && flags.length === 1 && flags[0] === '--all')
    throw refusal('starter_client_scaffold_all_unavailable', 'argv', 'The template covers checkout, payment status and recovery.',
      'A whole-store client must also supply product, cart and the other store surfaces.', `Run \`${usage}\` to copy the available blocks.`);
  if (target !== 'client' || (flags.length && !list))
    throw refusal('starter_argument_unknown', 'argv', 'The scaffold arguments are invalid.', 'The starter offers one client scaffold.',
      `Use \`${usage}\` or \`${usage} --list --json\`.`);

  const destination = join(root, directory);
  if (!list && !(await entry(dirname(destination)))?.isDirectory())
    throw refusal('starter_client_scaffold_parent_invalid', 'owned', 'The owned directory is missing or is a link.',
      'The client must be created inside the store.', 'Restore owned/ as a regular directory in the store.');
  if (!list && await entry(destination)) throw existingClient();
  const source = join(root, template);
  const { blocks, files, host, shippedProofDigest } = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  if (list) { process.stdout.write(encode(blocks)); return; }
  const contents = await Promise.all(files.map(async file => [file, await readFile(join(source, 'unit', file))]));
  // Reserve the directory before writing any file. Two scaffold invocations cannot claim the same destination.
  try { await mkdir(destination); }
  catch (error) { if (error.code === 'EEXIST') throw existingClient(); throw error; }
  for (const [file, bytes] of contents) {
    const path = join(destination, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }

  const proof = join(root, proofPath);
  const declared = await declare(proof, shippedProofDigest, host);
  if (declared) process.stdout.write(`Copied the client into ${directory}/ and declared it in ${proofPath}.\n`);
  else process.stdout.write(`Merge these entries into ${proofPath}:\n${encode({ host })}`);
}

function existingClient() {
  return refusal('starter_client_scaffold_exists', directory, `An entry already exists at ${directory}/.`,
    'The store owns the directory after it is created.',
    'Use the existing client or choose a store without one. If a failed scaffold left a partial owned/client/, remove it before rerunning.');
}

async function declare(path, shippedProofDigest, host) {
  async function pristine() {
    const info = await entry(path);
    if (!info?.isFile()) return;
    const bytes = await readFile(path);
    return digest(bytes) === shippedProofDigest ? { info, bytes } : undefined;
  }
  const before = await pristine();
  if (!before) return false;
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, encode({ ...JSON.parse(before.bytes), host }), { flag: 'wx', mode: before.info.mode });
  try {
    const latest = await pristine();
    if (!latest || latest.info.ino !== before.info.ino || latest.info.dev !== before.info.dev) return false;
    await rename(temporary, path);
    return true;
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
