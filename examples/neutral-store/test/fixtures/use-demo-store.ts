// Preload for child hosts. It adds the demo configurations and serves their proof file in place of the owned one,
// so a child started with `--configuration supplements` behaves the same in every store.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { configurations } from '../../owned/store.config.ts';
import { demoConfigurations, demoStorefrontProof } from './demo-store.ts';

Object.assign(configurations, demoConfigurations);

const ownedProof = fileURLToPath(new URL('../../owned/storefront-proof.json', import.meta.url));
const readFile = fs.readFile;
fs.readFile = (async (...args: Parameters<typeof readFile>) => {
  const path = args[0] instanceof URL ? fileURLToPath(args[0]) : args[0];
  return path === ownedProof ? JSON.stringify(demoStorefrontProof) : readFile(...args);
}) as typeof readFile;
syncBuiltinESMExports();
