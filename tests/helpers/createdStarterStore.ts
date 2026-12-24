import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';

const starter = resolve('examples/neutral-store');

/** The files that a created store has, its scaffolded client and that client's builds. */
export async function createStarterStore(store: string, change?: (store: string) => void) {
  const { owned, managed, sourceMappings } = JSON.parse(readFileSync(join(starter, 'ownership.json'), 'utf8')) as
    { owned: string[]; managed: string[]; sourceMappings: Record<string, string> };
  for (const file of [...owned.filter(path => !path.startsWith('owned/')), ...managed]) {
    const source = [file, sourceMappings[file]].find(path => path && existsSync(join(starter, path)));
    if (!source) continue;
    mkdirSync(dirname(join(store, file)), { recursive: true });
    copyFileSync(join(starter, source), join(store, file));
  }
  cpSync(join(starter, 'owned'), join(store, 'owned'), { recursive: true, filter: path => path !== join(starter, 'owned/client') });
  change?.(store);
  rmSync(join(store, 'owned/storefront-proof.json'), { force: true });
  execFileSync(process.execPath, ['lifecycle.mjs', 'scaffold', 'client'], { cwd: store, stdio: 'pipe' });
  const client = join(store, 'owned/client'), shared = { alias: { '@starter/shared': join(store, 'shared') } };
  await build({ root: store, logLevel: 'silent' });
  await build({ root: client, base: '/_owned-client/', resolve: shared, logLevel: 'silent' });
  await build({ root: client, resolve: shared, build: { ssr: 'src/entry-server.tsx', outDir: 'dist-server' }, logLevel: 'silent' });
  return store;
}
