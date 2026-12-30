// Preload for child hosts. It adds the demo configurations and serves their proof file in place of the owned one,
// so a child started with `--configuration supplements` behaves the same in every store.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { configurations } from '../../owned/store.config.ts';
import { demoConfigurations, demoStorefrontProof } from './demo-store.ts';

Object.assign(configurations, demoConfigurations);

const ownedProof = fileURLToPath(new URL('../../owned/storefront-proof.json', import.meta.url));
const ownedProofJson = JSON.stringify(demoStorefrontProof);
const isOwnedProof = (target: unknown) => {
  const path = target instanceof URL ? fileURLToPath(target) : Buffer.isBuffer(target) ? target.toString('utf8') : target;
  return path === ownedProof;
};
const readFile = fs.readFile;
fs.readFile = (async (...args: Parameters<typeof readFile>) => {
  if (!isOwnedProof(args[0])) return readFile(...args);
  const options = args[1];
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? ownedProofJson : Buffer.from(ownedProofJson);
}) as typeof readFile;
const readFileSync = fsSync.readFileSync;
fsSync.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
  if (!isOwnedProof(args[0])) return readFileSync(...args);
  const options = args[1];
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? ownedProofJson : Buffer.from(ownedProofJson);
}) as typeof readFileSync;
syncBuiltinESMExports();
