import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clientRefusal, proofPath } from './client-unit.mjs';

const directory = 'owned/client';
const template = 'templates/owned-client';
const usage = './lifecycle scaffold client';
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
  const { blocks, files, host, proofDefaults } = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  if (list) { process.stdout.write(encode(blocks)); return; }
  const proof = join(root, proofPath);
  const merge = `Merge these entries into ${proofPath}:\n${encode({ host })}`;
  let stage;
  try {
    stage = await mkdtemp(join(dirname(destination), '.scaffold-'));
    const client = join(stage, 'client');
    for (const file of files) {
      const path = join(client, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, await readFile(join(source, 'unit', file)), { flag: 'wx' });
    }
    const declaration = join(stage, 'proof.json');
    await writeFile(declaration, encode({ ...proofDefaults, host }), { flag: 'wx' });
    await publishClient(client, destination);
    try {
      // A hard link publishes the complete declaration only when the name is free.
      await link(declaration, proof);
      process.stdout.write(`Copied the client into ${directory}/ and declared it in ${proofPath}.\n`);
    } catch (error) {
      if (error.code === 'EEXIST') process.stdout.write(merge);
      else throw refusal('starter_client_scaffold_declaration_failed', proofPath, `The client was copied but the declaration could not be created (${error.code}).`,
        'The proof destination could not receive the declaration.', `Restore or create a complete proof file, then merge the printed host entries.\n${merge}`);
    }
  } catch (error) {
    if (error.code?.startsWith('starter_')) throw error;
    throw refusal('starter_client_scaffold_publish_failed', directory, `Could not copy the client (${error.code}).`,
      'The client directory could not be staged or published.', 'Check free space and write permissions under owned/, then rerun the command.');
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

function existingClient() {
  return refusal('starter_client_scaffold_exists', directory, `An entry already exists at ${directory}/.`,
    'The store owns the directory after it is created.',
    'Use the existing client or choose a store without one.');
}

async function publishClient(client, destination) {
  // Reserve the name only after every file is staged. Rename replaces our empty reservation.
  try { await mkdir(destination); }
  catch (error) { if (error.code === 'EEXIST') throw existingClient(); throw error; }
  try { await rename(client, destination); }
  catch (error) {
    // Preserve any files written into the reservation by another process.
    await rmdir(destination).catch(() => undefined);
    throw error;
  }
}
