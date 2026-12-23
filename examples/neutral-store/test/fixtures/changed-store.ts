/** Turns a created store into the changed store: its own brand, market, prices and products, in owned files only. */
import assert from 'node:assert/strict';
import { cpSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const changes = fileURLToPath(new URL('./changed-store/', import.meta.url));

/** Returns a check that every managed file still has the bytes that the store was created with. */
export function applyChangedStore(target: string): () => void {
  const { owned, managed }: { owned: string[]; managed: string[] } = JSON.parse(readFileSync(resolve(target, 'ownership.json'), 'utf8'));
  const shipped = new Map(managed.map(path => [path, readFileSync(resolve(target, path))] as const));
  for (const file of readdirSync(changes)) {
    const path = `owned/${file.replace(/\.txt$/u, '')}`;
    assert.ok(owned.includes(path), path);
    cpSync(resolve(changes, file), resolve(target, path));
  }
  return () => { for (const [path, bytes] of shipped) assert.deepEqual(readFileSync(resolve(target, path)), bytes, path); };
}
