import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { generateOwnedClientTemplate } from './generate-owned-client-template.mjs';
import { ownedClientImportViolations } from '../examples/neutral-store/test/owned-client-imports.ts';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { storefrontFixtureStates } from '@openlup/platform/storefront/testing';

const root = resolve(import.meta.dirname, '..');
const source = 'examples/storefront-fixture-ui/blocks';
const output = 'examples/neutral-store/templates/owned-client';
const proof = 'examples/neutral-store/owned/storefront-proof.json';

test('the owned client template equals its generator output, and a fixture view edit is detected', async () => {
  await generateOwnedClientTemplate(root, { check: true });
  const temporary = await mkdtemp(join(tmpdir(), 'storefront-template-'));
  try {
    await mkdir(dirname(join(temporary, proof)), { recursive: true });
    for (const path of [source, output, proof]) await cp(join(root, path), join(temporary, path), { recursive: true });
    const defaultProof = join(temporary, proof);
    const pristine = await readFile(defaultProof, 'utf8');
    await writeFile(defaultProof, pristine + '\n');
    await expect(generateOwnedClientTemplate(temporary, { check: true })).rejects.toThrow('template drift at manifest.json');
    await writeFile(defaultProof, pristine);
    const view = join(temporary, source, 'src/checkout.tsx');
    await writeFile(view, (await readFile(view, 'utf8')).replace('Place order', 'Submit order'));
    await expect(generateOwnedClientTemplate(temporary, { check: true })).rejects.toThrow('template drift at unit/src/checkout.tsx');
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('generated blocks use browser bindings and list catalogue states and anchors', async () => {
  const manifest = JSON.parse(await readFile(join(root, output, 'manifest.json'), 'utf8'));
  const browserFiles: string[] = manifest.files.filter((file: string) => file.startsWith('src/'));
  for (const file of browserFiles) {
    const source = await readFile(join(root, output, 'unit', file), 'utf8');
    expect(ownedClientImportViolations(`owned/client/${file}`, source), file).toEqual([]);
    if (file === 'src/main.tsx') expect(source).toMatch(/import ['"]\.\/style\.css['"]/u);
    else if (file === 'src/env.d.ts') expect(source).toContain("declare module '*.css';");
    else expect(source).not.toMatch(/\.css['"]/u);
  }
  for (const block of manifest.blocks) {
    for (const state of block.fixtureStates) expect(storefrontFixtureStates.some(item => item.id === state), state).toBe(true);
    for (const [group, anchors] of Object.entries(block.anchors)) {
      for (const anchor of anchors as string[]) expect(Object.keys(storefrontAnchor[group as keyof typeof storefrontAnchor])).toContain(anchor);
    }
  }
  const violation = ownedClientImportViolations('owned/client/src/checkout.tsx', "import { evaluateOffer } from '@starter/shared/offer';");
  expect(violation[0]?.message).toContain('evaluateOffer');
});

test('every advertised block contains the local imports needed to build it', async () => {
  const manifest = JSON.parse(await readFile(join(root, output, 'manifest.json'), 'utf8'));
  for (const { id, files } of manifest.blocks as { id: string; files: string[] }[]) {
    for (const file of files.filter(path => path.startsWith('src/'))) {
      const bytes = await readFile(join(root, output, 'unit', file), 'utf8');
      for (const { fileName } of ts.preProcessFile(bytes, true).importedFiles) {
        if (!fileName.startsWith('.')) continue;
        const path = posix.join(posix.dirname(file), fileName);
        expect(['', '.ts', '.tsx'].some(ext => files.includes(path + ext))
          || (file === 'src/main.tsx' && fileName === './style.css' && files.includes(path)), `${id}: ${file} imports ${fileName}`).toBe(true);
      }
    }
  }
});
