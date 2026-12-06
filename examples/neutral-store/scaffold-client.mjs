import { createHash } from 'node:crypto';
import { constants, lstatSync, writeFileSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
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
  const { blocks, files, host, proofDefaults, proofDefaultsSha256 } = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  if (list) { process.stdout.write(encode(blocks)); return; }
  let stage;
  let copied = false;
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

    // Absent declaration publication order:
    // Step                      | Recovery if interrupted before the step
    // 1. mkdir owned/client     | Retry scaffold.
    // 2. rename staged client   | Remove the empty owned/client reservation and retry.
    // 3. link staged proof      | Run the restore command flushed after step 2.
    // After step 3 both entries are published; no recovery is needed.
    await publishClient(client, destination);
    copied = true;
    await publishDeclaration(root, stage, declaration, host, proofDefaultsSha256);
  } catch (error) {
    if (copied) throw error;
    if (stage) await rm(stage, { recursive: true, force: true });
    if (error.code?.startsWith('starter_')) throw error;
    throw refusal('starter_client_scaffold_publish_failed', directory, `Could not copy the client (${error.code}).`,
      'The client directory could not be staged or published.', 'Check free space and write permissions under owned/, then rerun the command.');
  }
}

// A concurrent atomic save can change the name between lstat and open.
async function proofDigest(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) return;
    return createHash('sha256').update(await file.readFile()).digest('hex');
  } finally { await file.close(); }
}

function restoreCommand(path) {
  return `node -e 'require("node:fs").linkSync(require("node:process").argv[1], "${proofPath}")' -- '${path}'`;
}

export function writeScaffoldGuidance(output, fd = 2) {
  // Write directly to the descriptor so a closed pipe cannot emit a stream error.
  try { writeFileSync(fd, output); }
  catch { /* Guidance is advisory. */ }
}

function printRecovery(instructions, path) {
  writeScaffoldGuidance(`${instructions}\n${restoreCommand(path)}\n`);
}

async function publishDeclaration(root, stage, proposal, host, defaultsDigest) {
  const proof = join(root, proofPath);
  const original = join(stage, 'original-proof');
  const stagedOriginal = relative(root, original);
  const stagedProposal = relative(root, proposal);
  const merge = `Merge these entries into ${proofPath}:\n${encode({ host })}`;
  const success = `Copied the client into ${directory}/ and declared it in ${proofPath}.\n`;
  let displaced = false;
  const finish = async output => {
    await rm(stage, { recursive: true });
    writeScaffoldGuidance(output, 1);
  };
  try {
    // Begin printing recovery in the same turn that observes the completed client rename.
    const current = lstatSync(proof, { throwIfNoEntry: false });
    if (!current) {
      printRecovery(`If interrupted and ${proofPath} is absent, restore the staged declaration with:`, stagedProposal);
      // Publish a complete declaration only when the name is free.
      try {
        await link(proposal, proof);
      } catch (error) {
        if (error.code !== 'EEXIST' || !(await entry(proof))?.isFile()) throw error;
        return await finish(merge);
      }
      return await finish(success);
    }
    if (!current.isFile()) throw new Error('proof destination is not a regular file');
    if (await proofDigest(proof) !== defaultsDigest) {
      return await finish(merge);
    }

    // Flush the recovery instructions before moving the destination entry.
    printRecovery(`Scaffold recovery proposal: ${stagedProposal}. If interrupted and ${proofPath} is absent, restore the regular original with:`, stagedOriginal);
    await rename(proof, original);
    displaced = true;
    if (!(await entry(original))?.isFile() || await proofDigest(original) !== defaultsDigest)
      throw new Error('proof changed before activation');
    await link(proposal, proof);
    displaced = false;
    await finish(success);
  } catch (error) {
    // Restore only a regular displaced entry and only if the name is still free.
    if (displaced) {
      try {
        if ((await entry(original))?.isFile()) {
          await link(original, proof);
          await unlink(original);
        }
      } catch { /* Leave the backup available if restoration cannot finish. */ }
    }
    const current = await entry(proof).catch(() => undefined);
    const backup = await entry(original).catch(() => undefined);
    const staged = await entry(proposal).catch(() => undefined);
    const retained = [current && proofPath, backup && stagedOriginal, staged && stagedProposal].filter(Boolean).join(', ');
    const reconcile = staged?.isFile()
      ? `Keep a regular destination and reconcile any retained edits before merging host from ${stagedProposal}.`
      : 'Check the destination declaration and remove any staging files after proof passes.';
    const restore = !current && (backup?.isFile() || !backup && staged?.isFile())
      ? `\nIf ${proofPath} is absent, restore with:\n${restoreCommand(backup ? stagedOriginal : stagedProposal)}` : '';
    throw Object.assign(clientRefusal('starter_client_scaffold_declaration_failed',
      `The client was copied into ${directory}/ but activation stopped (${error.code ?? error.message}). Entries: ${retained}.`,
      'The destination changed, is nonregular, or could not receive the declaration.',
      `Inspect any nonregular entry without following it and resolve it under exclusive access. ${reconcile}${restore}`,
      `Run \`npm run proof:fixture\` before removing ${relative(root, stage)}/.`), { path: proofPath });
  }
}

function existingClient() {
  return refusal('starter_client_scaffold_exists', directory, `An entry already exists at ${directory}/.`,
    'The store owns the directory after it is created.',
    `If an interrupted scaffold left ${directory}/ empty, run \`rmdir ${directory}\` and retry. Otherwise, use the existing client or choose a store without one.`);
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
