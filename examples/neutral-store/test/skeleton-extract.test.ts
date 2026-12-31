import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { planAppUpgrade, applyAppUpgrade } from '@openlup/platform/lifecycle';
import { referenceCardProvider } from '../host/us-exclusive-tax.ts';

const skeletonModule = await import(new URL('../skeleton-extract.mjs', import.meta.url).href) as {
  skeletonOwnedFiles: readonly string[];
  prepareSkeleton(source: string): Promise<{
    extractSkeleton?: (options: { target: string; provenance: { kind: string }; application: unknown }) => Promise<void>;
    portRefusal?: string;
  }>;
  projectToSkeletonSnapshot(snapshot: { version: string; files: Record<string, string>; regions?: Record<string, string> }): {
    version: string;
    files: Record<string, string>;
    regions?: Record<string, string>;
  };
};
const { projectToSkeletonSnapshot, skeletonOwnedFiles } = skeletonModule;

const starterRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoNodeModules = resolve(starterRoot, '../../node_modules');

async function installSkeletonTestModules(target: string): Promise<void> {
  const targetModules = join(target, 'node_modules');
  await mkdir(targetModules, { recursive: true });
  const copiedTop = new Set(['react', 'react-dom', 'typescript', 'vite', '@types', '@openlup']);
  for (const entry of await readdir(repoNodeModules)) {
    if (copiedTop.has(entry)) continue;
    await symlink(join(repoNodeModules, entry), join(targetModules, entry), 'dir');
  }
  for (const name of ['react', 'react-dom', 'typescript', 'vite', '@types/react', '@types/react-dom', '@types/node', '@types/pg', '@openlup/core', '@openlup/outbox', '@openlup/platform']) {
    const dst = join(targetModules, name);
    await mkdir(join(dst, '..'), { recursive: true });
    await cp(join(repoNodeModules, name), dst, { recursive: true, dereference: true });
  }
  const pkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  const lockPackages: Record<string, unknown> = {
    '': { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies },
  };
  for (const name of ['react', 'react-dom', '@types/react', '@types/react-dom', 'typescript', 'vite']) {
    const depPkg = JSON.parse(await readFile(join(targetModules, name, 'package.json'), 'utf8'));
    lockPackages[`node_modules/${name}`] = { version: depPkg.version };
    if (pkg.dependencies?.[name]) pkg.dependencies[name] = depPkg.version;
    if (pkg.devDependencies?.[name]) pkg.devDependencies[name] = depPkg.version;
  }
  await writeFile(join(target, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  await writeFile(join(target, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: lockPackages }, null, 2) + '\n');
}

test('installed skeleton refuses a valid parent forward import before writing and keeps a clean sibling usable', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-order-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const parent = join(scratch, 'parent');
  const target = join(scratch, 'sibling');
  execFileSync(process.execPath, ['extract.mjs', parent], { cwd: starterRoot });
  await symlink(repoNodeModules, join(parent, 'node_modules'), 'dir');
  const invoke = () => spawnSync(process.execPath, ['lifecycle.mjs', 'scaffold', 'skeleton', target],
    { cwd: parent, encoding: 'utf8' });
  const path = join(parent, 'owned/renewal.config.ts');
  const original = await readFile(path, 'utf8');
  const custom = "import { quoteConfigurations } from './quote.config.ts';\n" + original +
    '\nexport const localQuote = quoteConfigurations.supplements;\n';
  await writeFile(path, custom);
  assert.ok((await import(path)).localQuote);
  const refused = invoke();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /^starter_skeleton_port_required\nObserved: .*owned\/renewal\.config\.ts.*\nCause: .+\nFix: .*clean sibling.*\nRecheck: .+/u);
  assert.equal(refused.stdout, '');
  assert.equal(existsSync(target), false);
  assert.equal(await readFile(path, 'utf8'), custom);
  await mkdir(target);
  assert.equal(invoke().status, 2);
  assert.deepEqual(await readdir(target), []);
  await writeFile(path, original);

  const store = join(parent, 'owned/store.config.ts');
  const config = await readFile(store, 'utf8');
  const captured = config + '\nexport const Math = globalThis.Math;\n';
  await writeFile(store, captured);
  assert.equal((await import(store)).selectConfiguration().id, 'supplements');
  const collision = invoke();
  assert.equal(collision.status, 2, collision.stderr);
  assert.match(collision.stderr, /^starter_skeleton_port_required\nObserved: .*owned\/subscription-editing\.ts.*\nCause: .*Math.*owned\/store\.config\.ts.*\nFix: .*clean sibling.*\nRecheck: .+/u);
  assert.equal(collision.stdout, '');
  assert.deepEqual(await readdir(target), []);
  assert.equal(await readFile(store, 'utf8'), captured);
  await rm(target, { recursive: true });
  assert.equal(invoke().status, 2);
  assert.equal(existsSync(target), false);
  await writeFile(store, config);
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  await symlink(repoNodeModules, join(target, 'node_modules'), 'dir');
  assert.ok((await import(join(target, 'owned/store.config.ts'))).selectConfiguration().id);
});

test('skeleton projects each bundle once and refuses unsupported transfers before writing', async t => {
  const { prepareSkeleton } = skeletonModule;
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-transfer-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const parent = join(scratch, 'parent');
  const target = join(scratch, 'sibling');
  execFileSync(process.execPath, ['extract.mjs', parent], { cwd: starterRoot });
  const owned = (path: string) => join(parent, 'owned', path);
  const read = (path: string) => readFile(owned(path), 'utf8');
  const mount = await read('host-mount.ts');
  const config = await read('store.config.ts');
  const quote = await read('quote.config.ts');
  const contracts = await read('operation-types.ts');
  const refuse = async (path: string) => {
    const { extractSkeleton, portRefusal } = await prepareSkeleton(parent);
    assert.equal(extractSkeleton, undefined);
    assert.ok(portRefusal?.startsWith('starter_skeleton_port_required\n') && portRefusal.includes('owned/' + path), portRefusal);
    assert.equal(existsSync(target), false);
  };
  for (const name of ['extra.ts', '.helper.ts', 'client', 'data.json']) {
    if (name === 'client') await mkdir(owned(name));
    else await writeFile(owned(name), '{}');
    await refuse(name);
    await rm(owned(name), { recursive: true });
  }
  await writeFile(owned('operation-types.ts'), 'export const schema = {};');
  await refuse('operation-types.ts');
  await writeFile(owned('operation-types.ts'), contracts);
  for (const code of [
    "import { x as y } from './.helper.ts';", "import data from './data.json' with { type: 'json' };",
    "export { default as data } from './data.json';", "export * from './fragments.ts';", "import '#merchant';",
    "import { copy } from '@store/copy';", "import { x } from '../host/merchant.ts';",
    "const load = () => import('../client/pages/checkout.ts');", "const load = (path: string) => import(path);",
    "type Operation = import('./merchant.ts').Operation;", "const data = require('./data.json');",
  ]) {
    await writeFile(owned('host-mount.ts'), code + '\n' + mount);
    await refuse('host-mount.ts');
  }
  await writeFile(owned('host-mount.ts'), mount);
  const first = "import { quoteConfigurations } from './quote.config.ts';";
  const second = "import { demoRenewalConfig } from './renewal.config.ts';";
  for (const changed of [
    config.replace(first, first.replace('quoteConfigurations', 'quoteConfigurations as quotes')),
    config.replace(first + '\n' + second, second + '\n' + first),
    "import { extra } from './quote.config.ts';\n" + config,
  ]) {
    await writeFile(owned('store.config.ts'), changed);
    await writeFile(owned('quote.config.ts'), quote + '\nexport const extra = 1;');
    await refuse('store.config.ts');
  }
  await writeFile(owned('store.config.ts'), config);
  await writeFile(owned('quote.config.ts'), quote.replace('export const', 'const'));
  await refuse('store.config.ts');
  await writeFile(owned('quote.config.ts'), "export { quoteConfigurations } from '../shared/quote-config.ts';");
  await refuse('quote.config.ts');
  await writeFile(owned('quote.config.ts'), quote + '\nconst inputs = 42;');
  await refuse('store.config.ts');
  for (const code of [
    'export const Math = globalThis.Math;',
    'export function Math() { return 1; }',
  ]) {
    await writeFile(owned('quote.config.ts'), quote + '\n' + code);
    await refuse('subscription-editing.ts');
  }
  for (const code of [
    'export const alias = choices;',
    'export const short = { choices };',
    'export const key = { [choices.name]: true };',
    'export function fallback() { let key; ({ key = choices } = {}); return key; }',
  ]) {
    await writeFile(owned('quote.config.ts'), quote + '\n' + code);
    await refuse('quote.config.ts');
  }
  await writeFile(owned('quote.config.ts'), quote);
  const editor = await read('editor-copy.ts');
  await writeFile(owned('editor-copy.ts'), editor + '\nexport const alias = editorEn;');
  await refuse('editor-copy.ts');
  await writeFile(owned('editor-copy.ts'), editor.replace('const en =', 'const custom ='));
  await refuse('editor-copy.ts');
  await writeFile(owned('editor-copy.ts'), editor);
  const copy = await read('copy.ts');
  await writeFile(owned('copy.ts'), copy + '\nexport const alias = editorEn;');
  await refuse('copy.ts');
  await writeFile(owned('copy.ts'), copy.replace('Sandbox payment choice', 'Select a method'));
  await writeFile(owned('quote.config.ts'), quote + '\nexport const label = (choices: string) => ({ choices, Math: globalThis.Math });');
  const literal = "\nexport const note = `\nimport { x } from './.helper.ts';\n`;\n";
  await writeFile(owned('host-mount.ts'), mount + literal);
  // An upgrade leaves owned files untouched. A later edit can migrate just one.
  const currentBrief = "import type { StoreBrief } from '@openlup/platform/lifecycle/contracts';";
  const oldBrief = "import type { StoreBrief } from '@openlup/platform/lifecycle';";
  for (const path of ['brief-store.ts', 'store.config.ts', 'brief.ts']) {
    const current = await read(path);
    assert.ok(current.includes(currentBrief));
    await writeFile(owned(path), current.replace(currentBrief, oldBrief));
  }
  const address = await read('acquisition-addresses.ts');
  const currentAddress = "import type { AcquisitionAddressReference } from '@openlup/platform/marketing/read-contracts';";
  const oldAddress = "import type { AcquisitionAddressReference } from '@openlup/platform/marketing/contracts';";
  assert.ok(address.includes(currentAddress));
  await writeFile(owned('acquisition-addresses.ts'), address.replace(currentAddress, oldAddress.replace('import type', 'import')));
  await refuse('acquisition-addresses.ts');
  await writeFile(owned('acquisition-addresses.ts'), address.replace(currentAddress, oldAddress));
  const retained = await prepareSkeleton(parent);
  assert.ok(retained.extractSkeleton, retained.portRefusal);
  await writeFile(owned('store.config.ts'), config.replace(currentBrief, oldBrief.replace('import type', 'import')));
  await refuse('store.config.ts');
  await writeFile(owned('store.config.ts'), config);
  const prepared = await prepareSkeleton(parent);
  assert.ok(prepared.extractSkeleton, prepared.portRefusal);
  await writeFile(owned('host-mount.ts'), "import '../other.ts';\n" + mount);
  await prepared.extractSkeleton({ target, provenance: { kind: 'local-candidate' },
    application: JSON.parse(await readFile(join(parent, 'package.json'), 'utf8')) });
  assert.ok((await readFile(join(target, 'owned/host-mount.ts'), 'utf8')).endsWith(literal));
  assert.match(await readFile(join(target, 'owned/copy.ts'), 'utf8'), /Select a method/u);
  for (const path of ['store.config.ts', 'brief.ts']) {
    const projected = await readFile(join(target, 'owned', path), 'utf8');
    assert.equal(projected.split(currentBrief).length, 2);
    assert.ok(!projected.includes(oldBrief));
  }
  assert.ok((await read('brief-store.ts')).includes(oldBrief));
  assert.equal(await read('acquisition-addresses.ts'), address.replace(currentAddress, oldAddress));
  const projectedConfig = await readFile(join(target, 'owned/store.config.ts'), 'utf8');
  assert.equal(projectedConfig.split(currentAddress).length, 2);
  assert.ok(!projectedConfig.includes(oldAddress));
});

test('extract.mjs --skeleton creates a thin skeleton with 9 owned files, _managed/ runtime, and retired vanilla-TS shopper pages', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-extract-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');

  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });

  const origin = JSON.parse(await readFile(join(target, '.starter-origin.json'), 'utf8'));
  assert.equal(origin.profile, 'skeleton');

  // Exactly 9 merchant files directly under owned/ (excluding owned/client/ directory).
  const ownedEntries = await readdir(join(target, 'owned'), { withFileTypes: true });
  const directOwnedFiles = ownedEntries.filter(entry => entry.isFile()).map(entry => `owned/${entry.name}`).sort();
  assert.deepEqual(directOwnedFiles, [...skeletonOwnedFiles].sort());
  assert.ok(ownedEntries.some(entry => entry.isDirectory() && entry.name === 'client'));

  // Maintainer tests and retired vanilla-TS shopper pages are absent; /operator remains managed.
  assert.equal(existsSync(join(target, 'test')), false);
  assert.equal(existsSync(join(target, '_managed/test')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/storefront.ts')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/checkout.ts')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/account.ts')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/operator.ts')), true);

  // Managed header parity, ownership tracking, and skeleton package.json scripts.
  const hostServerHead = (await readFile(join(target, '_managed/host/server.ts'), 'utf8')).split('\n')[0] ?? '';
  assert.match(hostServerHead, /^\/\/ Managed by OpenLup\./u);
  const skeletonOwnership = JSON.parse(await readFile(join(target, 'ownership.json'), 'utf8')) as { owned: string[]; managed: string[];
    providerSeams: { host: string } & Record<'called' | 'refused', { symbol: string; file: string; host?: string }[]> };
  assert.ok(skeletonOwnership.owned.includes('.mcp.json'), 'skeleton ownership.json includes .mcp.json');
  const skeletonMcp = JSON.parse(await readFile(join(target, '.mcp.json'), 'utf8')) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  assert.deepEqual(Object.keys(skeletonMcp.mcpServers).sort(), ['openlup-context', 'openlup-recipe', 'openlup-settings']);
  // The recipe commands read this record, so each seam names the skeleton file that exports it.
  const { host, called, refused } = skeletonOwnership.providerSeams;
  for (const path of [host, ...called.map(seam => seam.host ?? '')]) assert.equal(existsSync(join(target, path)) && path !== '', true, path);
  for (const seam of [...called, ...refused]) {
    assert.match(await readFile(join(target, seam.file), 'utf8'), new RegExp(`export function ${seam.symbol}\\b`, 'u'));
  }
  const managedSet = new Set(skeletonOwnership.managed);
  const walkManaged = async (dir: string, prefix: string): Promise<string[]> => {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) out.push(...await walkManaged(join(dir, entry.name), rel));
      else out.push(rel);
    }
    return out;
  };
  for (const rel of await walkManaged(join(target, '_managed'), '_managed')) {
    assert.ok(managedSet.has(rel), `untracked _managed file: ${rel}`);
  }
  const initialPkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(initialPkg.scripts['publish-gate'], undefined);
  assert.equal(initialPkg.scripts['provider:qualify'], undefined);
  assert.equal(initialPkg.scripts['proof:target'], undefined);
  assert.equal(initialPkg.scripts.lint, 'eslint');
  assert.equal(initialPkg.scripts.verify, 'npm run lint && node lifecycle.mjs verify');
  assert.equal(existsSync(join(target, 'eslint.config.mjs')), true);
  assert.equal(initialPkg.scripts['test:browser'], 'playwright test --config _managed/playwright.config.ts');
  assert.equal(initialPkg.scripts.settings, 'openlup settings --app ./_managed/owned/settings-host.ts');

  // Pre-scaffolded owned/client and proof declaration cover shopper routes.
  const proof = JSON.parse(await readFile(join(target, 'owned/storefront-proof.json'), 'utf8'));
  assert.equal(proof.host?.client?.directory, 'owned/client');
  assert.ok(Array.isArray(proof.host?.client?.paths) && proof.host.client.paths.includes('/checkout'));
  assert.equal(proof.host?.surfaceClients?.checkout, 'owned');

  // Materialize a real node_modules directory (copying the checked packages + @openlup/*, symlinking other deps).
  await installSkeletonTestModules(target);

  const typecheck = spawnSync(process.execPath, ['_managed/client-unit.mjs', 'typecheck'], { cwd: target, encoding: 'utf8' });
  assert.equal(typecheck.status, 0, typecheck.stderr + typecheck.stdout);

  const build = spawnSync(process.execPath, ['_managed/client-unit.mjs', 'build'], { cwd: target, encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr + build.stdout);
  assert.equal(existsSync(join(target, 'dist/index.html')), true);
  assert.equal(existsSync(join(target, 'owned/client/dist/index.html')), true);
  assert.equal(existsSync(join(target, 'owned/client/dist-server/entry-server.js')), true);

  // Guardrail ESLint config passes on clean scaffolded client and rejects planted forbidden imports, direct action fetch, and minor-unit math.
  const eslintBin = resolve(target, 'node_modules/eslint/bin/eslint.js');
  const cleanLint = spawnSync(process.execPath, [eslintBin], { cwd: target, encoding: 'utf8' });
  assert.equal(cleanLint.status, 0, cleanLint.stderr + cleanLint.stdout);
  const planted = join(target, 'owned/client/src/planted-violation.tsx');
  await writeFile(planted, [
    "import pg from 'pg';",
    "export function Bad({ totalMinor }: { totalMinor: number }) {",
    "  void fetch('/api/actions/checkout.create');",
    '  return <span>{pg ? totalMinor / 100 : 0}</span>;',
    '}',
    '',
  ].join('\n'));
  const badLint = spawnSync(process.execPath, [eslintBin], { cwd: target, encoding: 'utf8' });
  assert.notEqual(badLint.status, 0);
  assert.match(badLint.stdout + badLint.stderr, /openlup-storefront\/no-forbidden-imports/u);
  assert.match(badLint.stdout + badLint.stderr, /openlup-storefront\/no-direct-action-fetch/u);
  assert.match(badLint.stdout + badLint.stderr, /openlup-storefront\/no-minor-unit-math/u);
  await rm(planted, { force: true });
});

test('projectToSkeletonSnapshot upgrades pre-1.24.0 4-bullet AGENTS.md and preserves future AGENTS.md updates', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-agents-upgrade-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  const standard = join(scratch, 'standard');
  const extractOut = execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { encoding: 'utf8', stdio: 'pipe' });
  assert.equal(extractOut.split('\n')[0], `Created thin storefront skeleton: ${target}`);
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), standard], { stdio: 'pipe' });

  const ownership = JSON.parse(await readFile(join(starterRoot, 'ownership.json'), 'utf8')) as { managed: string[] };
  const currentFiles: Record<string, string> = {};
  for (const rel of ownership.managed) currentFiles[rel] = await readFile(resolve(standard, rel), 'utf8');

  const rulesRe = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu;
  const legacyBlock = [
    '<!-- BEGIN:openlup-agent-rules -->',
    '## OpenLup rules',
    '',
    '- **Read the installed guide first.** Read `node_modules/@openlup/core/docs/guide/README.md` (installed after `npm ci` / `npm install`) and `node_modules/@openlup/platform/AGENTS.md` before guessing any import or contract.',
    '- **Discover installed seams cleanly.** Run `./node_modules/.bin/openlup-context search "<concise English task or symbol>"` from the application root.',
    '- **Keep the engine in `@openlup/*`.** Never edit `node_modules/@openlup/` or `_managed/` — engine upgrades overwrite `_managed/` cleanly only when left untouched.',
    '- **Two-layer security model.** `eslint.config.mjs` (`createStorefrontEslintConfig`) is a fast-feedback DX guardrail for `owned/client/src/`. The hard security boundary for untrusted storefronts is the external `--target-url` publish gate run from a pristine runner.',
    '<!-- END:openlup-agent-rules -->',
  ].join('\n');
  const unifiedBlock = rulesRe.exec(await readFile(join(starterRoot, 'AGENTS.template.md'), 'utf8'))?.[0];
  assert.ok(unifiedBlock);
  const futureBlock = [
    '<!-- BEGIN:openlup-agent-rules -->',
    '## OpenLup rules',
    '',
    '- **Updated rule in 1.25.0.**',
    '<!-- END:openlup-agent-rules -->',
  ].join('\n');

  const legacyRaw = { ...currentFiles, 'skeleton-extract.mjs': 'function skeletonAgentRulesBlock() { return ""; }\n' };
  const legacySnap = projectToSkeletonSnapshot({ version: '1.23.0', files: legacyRaw, regions: { 'AGENTS.md': 'ignored-legacy-region' } });
  const unifiedSnap = projectToSkeletonSnapshot({ version: '1.24.0', files: currentFiles, regions: { 'AGENTS.md': unifiedBlock } });
  const futureSnap = projectToSkeletonSnapshot({ version: '1.25.0', files: currentFiles, regions: { 'AGENTS.md': futureBlock } });

  assert.equal(legacySnap.regions?.['AGENTS.md'], legacyBlock);
  assert.equal(unifiedSnap.regions?.['AGENTS.md'], unifiedBlock);
  assert.equal(futureSnap.regions?.['AGENTS.md'], futureBlock);

  // (a) Upgrade pre-1.24.0 skeleton (4-bullet AGENTS.md on disk) -> 1.24.0 with zero conflicts
  const { realpath } = await import('node:fs/promises');
  const canonicalTarget = await realpath(target);
  const schema = { min: 0, max: 0 };
  await writeFile(join(canonicalTarget, 'AGENTS.md'), (await readFile(join(canonicalTarget, 'AGENTS.md'), 'utf8')).replace(rulesRe, legacyBlock));
  await writeFile(join(canonicalTarget, '_managed/skeleton-extract.mjs'), legacySnap.files['_managed/skeleton-extract.mjs']!);
  const plan1 = await planAppUpgrade({ root: canonicalTarget, from: { ...legacySnap, schema }, to: { ...unifiedSnap, schema }, schemaVersion: 0 });
  assert.deepEqual(plan1.conflicts, []);
  await applyAppUpgrade({ root: canonicalTarget, from: { ...legacySnap, schema }, to: { ...unifiedSnap, schema }, schemaVersion: 0 });
  assert.equal(rulesRe.exec(await readFile(join(canonicalTarget, 'AGENTS.md'), 'utf8'))?.[0], unifiedBlock);

  // (b) Upgrade 1.24.0 skeleton -> 1.25.0 with updated AGENTS.md region applied verbatim
  const plan2 = await planAppUpgrade({ root: canonicalTarget, from: { ...unifiedSnap, schema }, to: { ...futureSnap, schema }, schemaVersion: 0 });
  assert.deepEqual(plan2.conflicts, []);
  await applyAppUpgrade({ root: canonicalTarget, from: { ...unifiedSnap, schema }, to: { ...futureSnap, schema }, schemaVersion: 0 });
  assert.equal(rulesRe.exec(await readFile(join(canonicalTarget, 'AGENTS.md'), 'utf8'))?.[0], futureBlock);
});

test('projectToSkeletonSnapshot upgrades _managed/ files with zero conflicts while preserving owned files and package.json', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-upgrade-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  const standard = join(scratch, 'standard');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), standard], { stdio: 'pipe' });

  const ownership = JSON.parse(await readFile(join(starterRoot, 'ownership.json'), 'utf8')) as {
    managed: string[];
  };
  const headeredFiles: Record<string, string> = {};
  for (const rel of ownership.managed) {
    headeredFiles[rel] = await readFile(resolve(standard, rel), 'utf8');
  }
  const templateAgents = await readFile(join(starterRoot, 'AGENTS.template.md'), 'utf8');
  const templateRegion = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu.exec(templateAgents)?.[0];
  assert.ok(templateRegion);
  const fromSnap = projectToSkeletonSnapshot({ version: '1.11.0', files: headeredFiles, regions: { 'AGENTS.md': templateRegion } });
  const nextRaw = { ...headeredFiles, Dockerfile: `${headeredFiles.Dockerfile}\n# upgraded\n` };
  const toSnap = projectToSkeletonSnapshot({ version: '1.12.0', files: nextRaw, regions: { 'AGENTS.md': templateRegion } });

  // Customize merchant-owned package.json and owned/copy.ts
  const { realpath } = await import('node:fs/promises');
  const merchantPkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  merchantPkg.dependencies = { ...merchantPkg.dependencies, 'merchant-ui-kit': '^1.0.0' };
  await writeFile(join(target, 'package.json'), JSON.stringify(merchantPkg, null, 2) + '\n');
  const customCopy = `${await readFile(join(target, 'owned/copy.ts'), 'utf8')}\n// merchant custom copy\n`;
  await writeFile(join(target, 'owned/copy.ts'), customCopy);

  const canonicalTarget = await realpath(target);
  const schema = { min: 0, max: 0 };
  const plan = await planAppUpgrade({
    root: canonicalTarget,
    from: { ...fromSnap, schema },
    to: { ...toSnap, schema },
    schemaVersion: 0,
  });
  assert.deepEqual(plan.conflicts, []);

  const applied = await applyAppUpgrade({
    root: canonicalTarget,
    from: { ...fromSnap, schema },
    to: { ...toSnap, schema },
    schemaVersion: 0,
  });
  assert.ok(applied.applied.includes('Dockerfile'));
  const skeletonDockerfile = await readFile(join(target, 'Dockerfile'), 'utf8');
  assert.match(skeletonDockerfile, /"_managed\/host\/entrypoint\.ts"/u);
  assert.doesNotMatch(skeletonDockerfile, /"host\/entrypoint\.ts"/u);
  assert.equal((await readFile(join(target, 'owned/copy.ts'), 'utf8')), customCopy);
  const afterPkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  assert.equal(afterPkg.dependencies['merchant-ui-kit'], '^1.0.0');
});

test('lifecycle scaffold skeleton creates an independent thin skeleton directory', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-lifecycle-skeleton-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'my-store');
  const res = spawnSync(process.execPath, [resolve(starterRoot, 'lifecycle.mjs'), 'scaffold', 'skeleton', target], {
    cwd: starterRoot,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(existsSync(join(target, '_managed/host/server.ts')), true);
  assert.match((await readFile(join(target, '_managed/host/server.ts'), 'utf8')).split('\n')[0] ?? '', /^\/\/ Managed by OpenLup\./u);
  assert.equal(existsSync(join(target, 'owned/store.config.ts')), true);
  assert.equal(existsSync(join(target, 'owned/client/src/main.tsx')), true);

  // Refusals: --skeleton rejects --mode and scaffold skeleton rejects non-empty directory.
  const modeRefusal = spawnSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), join(scratch, 'bad'), '--skeleton', '--mode', 'candidate'], {
    encoding: 'utf8',
  });
  assert.notEqual(modeRefusal.status, 0);
  const nonEmptyRefusal = spawnSync(process.execPath, [resolve(starterRoot, 'lifecycle.mjs'), 'scaffold', 'skeleton', target], {
    cwd: starterRoot,
    encoding: 'utf8',
  });
  assert.notEqual(nonEmptyRefusal.status, 0);

  // applicationRoot has no trailing slash so Playwright testIgnore regexes match .context/ paths.
  const { applicationRoot } = await import(new URL('../client-unit.mjs', import.meta.url).href) as { applicationRoot: string };
  assert.equal(applicationRoot.endsWith('/'), false);
  const escaped = applicationRoot.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  assert.equal(new RegExp(`^${escaped}/(?:\\.context|dist|artifacts)/`, 'u').test(`${applicationRoot}/.context/foo.spec.ts`), true);
});

test('skeleton AGENTS.md, README.md, and migration guide reference only existing paths and scripts (R-07)', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-docs-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });

  const pkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const agents = await readFile(join(target, 'AGENTS.md'), 'utf8');
  const readme = await readFile(join(target, 'README.md'), 'utf8');
  const combined = `${agents}\n${readme}`;

  assert.doesNotMatch(combined, /provider:qualify/u);
  for (const retired of ['owned/renewal.config.ts', 'owned/fragments.ts', 'owned/tax-adapter.ts', 'owned/market.config.ts', 'docs/customization.md', 'docs/proof.md']) {
    assert.equal(combined.includes(retired), false, `stale reference ${retired} found in skeleton docs`);
  }

  for (const match of combined.matchAll(/npm run ([a-z0-9:_-]+)/gu)) {
    const scriptName = match[1]!;
    if (scriptName === 'packages:check') continue;
    assert.ok(Object.hasOwn(pkg.scripts, scriptName), `skeleton doc references missing npm script: ${scriptName}`);
  }

  const localPrefixes = ['owned/', '_managed/', 'eslint.config.mjs', 'lifecycle.mjs', 'ownership.json', 'Dockerfile', 'compose.yaml', 'AGENTS.md', 'README.md', 'package.json'];
  for (const match of combined.matchAll(/`([^`\s]+)`/gu)) {
    const token = match[1]!;
    if (localPrefixes.some(prefix => token === prefix || token.startsWith(prefix))) {
      assert.equal(existsSync(join(target, token)), true, `skeleton doc references missing path: ${token}`);
    }
  }

  const migrationGuide = await readFile(resolve(starterRoot, '../../packages/core/docs/guide/how-to/build/migrate-to-storefront-skeleton.md'), 'utf8');
  assert.doesNotMatch(migrationGuide, /1\.12\.0/u);
  assert.match(migrationGuide, /1\.13\.0/u);
  assert.match(migrationGuide, /lifecycle candidate/u);
});

test('extracted skeleton builds fixture and serves dev loop HTTP 200 on / and /api/config (R-06/R-07)', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-e2e-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });

  await installSkeletonTestModules(target);

  for (const script of ['lint', 'typecheck', 'build', 'build:fixture']) {
    const run = spawnSync('npm', ['run', script], { cwd: target, encoding: 'utf8' });
    assert.equal(run.status, 0, `${script} failed:\n${run.stderr}\n${run.stdout}`);
  }

  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['--experimental-strip-types', '_managed/host/server.ts', '--data-mode', 'fixture', '--port', '0'], {
    cwd: target,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGTERM'); });
  const origin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
    let out = '';
    const timer = setTimeout(() => rejectOrigin(new Error(`fixture server timed out:\n${out}`)), 20_000);
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const m = /Fixture preview:\s+(http:\/\/127\.0\.0\.1:\d+)/u.exec(out);
      if (m) { clearTimeout(timer); resolveOrigin(m[1]!); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', code => { clearTimeout(timer); rejectOrigin(new Error(`fixture server exited (${String(code)}):\n${out}`)); });
  });

  const [home, cfg] = await Promise.all([fetch(`${origin}/`), fetch(`${origin}/api/config`)]);
  assert.equal(home.status, 200);
  assert.equal(cfg.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /data-openlup-fixture-banner/u);
});

test('installed scaffold carries verified release identity and refuses inconsistent inputs before writing', async t => {
  const { createHash } = await import('node:crypto');
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-scaffold-origin-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const parent = join(scratch, 'parent');
  execFileSync(process.execPath, ['extract.mjs', parent], { cwd: starterRoot });
  const read = async (path: string) => JSON.parse(await readFile(join(parent, path), 'utf8'));
  const write = async (path: string, value: unknown) => writeFile(join(parent, path), JSON.stringify(value));
  const version = '1.16.0', previous = '1.15.0', earlier = '1.9.0';
  const path = (v: string) => 'release-inputs/openlup-core-v' + v;
  const carrier = async (v: string) => JSON.parse(await readFile(join(starterRoot, path(v), 'manifest.json'), 'utf8'));
  const current = await carrier(version), prior = await carrier(previous), initial = await carrier(earlier);
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const lockDigest = async (v: string) => digest(await readFile(join(starterRoot, path(v), 'package-lock.json'), 'utf8'));
  const url = (v: string) => 'https://raw.githubusercontent.com/openlup/openlup/main/examples/neutral-store/' + path(v);
  const manifests = { [url(version)]: current, [url(previous)]: prior, [url(earlier)]: initial };
  const locks = Object.fromEntries([version, previous, earlier].map(v =>
    [url(v), join(starterRoot, path(v), 'package-lock.json')]));
  const invoke = (dir: string) => {
    const mock = `
      import { readFile } from 'node:fs/promises';
      const manifests = ${JSON.stringify(manifests)};
      const locks = ${JSON.stringify(locks)};
      globalThis.fetch = async url => {
        console.error('carrier request', url);
        const base = url.slice(0, url.lastIndexOf('/'));
        if (manifests[base] && url === base + '/manifest.json') return Response.json(manifests[base]);
        if (locks[base] && url === base + '/package-lock.json') return new Response(await readFile(locks[base]));
        return new Response(null, {status: 404});
      };`;
    return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
      'lifecycle.mjs', 'scaffold', 'skeleton', join(scratch, dir)], { cwd: parent, encoding: 'utf8' });
  };
  const sourceRevision = current.commit;
  const original = { schemaVersion: 2, mode: 'released', setVersion: version, sourceRevision,
    contentSha256: 'a'.repeat(64), lockfileSha256: await lockDigest(version) };
  const manifest = await read('package.json');
  const inventory = await read('ownership.json');
  const files = Object.fromEntries(await Promise.all(inventory.managed.slice().sort().map(async (path: string) =>
    [path, await readFile(join(parent, path), 'utf8')])));
  const rules = (await readFile(join(parent, 'AGENTS.md'), 'utf8')).match(/^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu)?.[0];
  assert.ok(rules);
  const pin = { snapshot: digest(JSON.stringify({ version, files }, null, 2) + '\n'), rules: digest(rules) };
  const lockText = await readFile(locks[url(version)]!, 'utf8');
  const { packages } = JSON.parse(lockText);
  for (const { name } of current.packages) {
    manifest.dependencies[name] = version;
    const dir = 'node_modules/' + name;
    await mkdir(join(parent, dir), { recursive: true });
    await write(dir + '/package.json', { version, name, openlupStarterSnapshots: { [version]: pin } });
  }
  await symlink(join(repoNodeModules, 'typescript'), join(parent, 'node_modules/typescript'), 'dir');
  const installed = structuredClone(packages);
  delete installed[''];
  const hidden = 'node_modules/.package-lock.json';
  await write(hidden, { lockfileVersion: 3, packages: installed });
  await write('.starter-origin.json', original);
  const refuse = (name: string) => {
    const result = invoke(name);
    assert.equal(result.status, 2, name + ' ' + result.stderr);
    assert.match(result.stderr, /starter_origin_invalid\nPath: .+\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
    assert.equal(existsSync(join(scratch, name)), false);
    return result.stderr;
  };
  const core = 'node_modules/@openlup/core';
  const alias = 'node_modules/legacy-core';
  const legacy = { name: '@openlup/core', version: previous };
  const pins = { 'legacy-core': 'npm:@openlup/core@' + previous };
  await write('package.json', { ...manifest, optionalDependencies: pins });
  await write('package-lock.json', { lockfileVersion: 3, packages: { ...packages, [alias]: legacy } });
  refuse('aliased-legacy-version');
  await write('package-lock.json', { lockfileVersion: 3, packages });
  refuse('manifest-only-alias');
  await write('package.json', { ...manifest, devDependencies: { '@openlup/core': previous } });
  refuse('duplicate-manifest-pin');
  await write('package.json', manifest);
  for (const [label, extra] of [
    ['url-pin', { '': { ...packages[''], peerDependencies: { helper: packages[core].resolved } } }],
    ['wrong-core-pin', { '': { dependencies: { ...manifest.dependencies, '@openlup/core': previous } } }],
    ['root-alias', { '': { ...packages[''], devDependencies: pins } }],
    ['same-version', { [alias]: { ...legacy, version } }],
    ['nested', { ['node_modules/plugin/' + core]: { version } }],
    ['encoded-url', { [alias]: { version, resolved: packages[core].resolved.replace('@openlup/core', '%40openlup%2F%63ore') } }],
    ['nested-pin', { 'node_modules/plugin': { dependencies: pins } }],
  ] as const) {
    await write('package-lock.json', { lockfileVersion: 3, packages: { ...packages, ...extra } });
    refuse(label);
  }
  await write('package-lock.json', { lockfileVersion: 3, packages });
  await write(hidden, { lockfileVersion: 3, packages: { ...installed, [alias]: legacy } });
  refuse('installed-alias');
  await write(hidden, { lockfileVersion: 3, packages: { ...installed, [core]: { ...installed[core], integrity: prior.packages[0].integrity } } });
  refuse('installed-integrity');
  await write(hidden, { lockfileVersion: 3, packages: installed });
  await write(core + '/package.json', legacy);
  refuse('wrong-installed-version');
  await write(core + '/package.json', { name: legacy.name, version });
  const custom = { helper: 'npm:some-helper@1' };
  await write('package.json', { ...manifest, optionalDependencies: custom });
  await write('package-lock.json', { lockfileVersion: 3, packages: { ...packages,
    '': { ...packages[''], optionalDependencies: custom }, 'node_modules/helper': { name: 'some-helper', version: '1.0.0' } } });
  const fresh = invoke('fresh');
  assert.equal(fresh.status, 0, fresh.stderr);

  assert.deepEqual(JSON.parse(await readFile(join(scratch, 'fresh/package.json'), 'utf8')).optionalDependencies, custom);
  await write('package.json', manifest);
  await write('package-lock.json', { lockfileVersion: 3, packages });
  await rm(join(parent, hidden));

  const origin = (name: string) => JSON.parse(execFileSync(process.execPath, ['lifecycle.mjs', 'origin'],
    { cwd: join(scratch, name), encoding: 'utf8' }));
  const freshOrigin = origin('fresh');
  assert.equal(freshOrigin.starterVersion, version);
  assert.equal(freshOrigin.mode, 'released');
  assert.equal(freshOrigin.sourceRevision, sourceRevision);
  const transition = { from: previous, to: version, source: 'released carrier' };
  const parentUpgrade = { ...original, setVersion: previous, sourceRevision: prior.commit, lockfileSha256: await lockDigest(previous), upgrade: transition };
  await write('.starter-origin.json', parentUpgrade);
  const result = invoke('upgraded');
  assert.equal(result.status, 0, result.stderr);

  assert.equal(origin('upgraded').starterVersion, version);
  const upgraded = JSON.parse(await readFile(join(scratch, 'upgraded', '.starter-origin.json'), 'utf8'));
  assert.equal(upgraded.parentOrigin.setVersion, transition.from);
  assert.equal(upgraded.parentOrigin.sourceRevision, prior.commit);
  assert.equal(upgraded.upgrade, undefined);
  assert.equal(upgraded.sourceRevision, current.commit);
  for (const [label, from] of [['downgrade', '1.17.0'], ['equal', version], ['before-origin', earlier]] as const) {
    await t.test(label, async () => {
      await write('.starter-origin.json', { ...parentUpgrade, upgrade: { ...transition, from } });
      assert.doesNotMatch(refuse(label), /carrier request/u);
    });
  }
  await write('.starter-origin.json', parentUpgrade);
  delete manifests[url(version)];
  await t.test('missing effective manifest', () => { refuse('missing-effective-manifest'); });
  manifests[url(version)] = current;
  const effectiveLock = locks[url(version)]!;
  delete locks[url(version)];
  await t.test('missing effective lock', () => { refuse('missing-effective-lock'); });
  const tampered = join(scratch, 'tampered.json');
  locks[url(version)] = tampered;
  const malformed = JSON.parse(lockText);
  delete malformed.packages[''].dependencies['@openlup/core'];
  await writeFile(tampered, JSON.stringify(malformed));
  await t.test('incomplete effective lock root', () => { refuse('incomplete-effective-root'); });
  const local = JSON.parse(lockText);
  local.packages['node_modules/@openlup/platform'].resolved = 'file:artifacts/openlup-platform.tgz';
  await writeFile(tampered, JSON.stringify(local));
  await t.test('non-registry effective lock', () => { refuse('local-effective-lock'); });
  for (const { name } of current.packages) {
    const lock = JSON.parse(lockText);
    lock.packages['node_modules/' + name].integrity = prior.packages[0].integrity;
    await writeFile(tampered, JSON.stringify(lock));
    await t.test('effective lock disagrees on ' + name, () => { refuse('wrong-' + name.slice(9)); });
  }
  locks[url(version)] = effectiveLock;
  const multiHop = { ...parentUpgrade, setVersion: earlier, sourceRevision: initial.commit, lockfileSha256: await lockDigest(earlier) };
  await write('.starter-origin.json', multiHop);
  const multi = invoke('multi');
  assert.equal(multi.status, 0, multi.stderr);
  const child = JSON.parse(await readFile(join(scratch, 'multi', '.starter-origin.json'), 'utf8'));
  assert.deepEqual(child.parentOrigin, { setVersion: earlier, sourceRevision: initial.commit });
  assert.equal(child.setVersion, version);
  assert.equal(child.sourceRevision, current.commit);
  assert.equal(multi.stderr.match(/carrier request/gu)?.length, 6);
  for (const release of [earlier, previous, version]) {
    const path = locks[url(release)]!;
    const duplicate = JSON.parse(await readFile(path, 'utf8'));
    duplicate.packages[alias] = legacy;
    await writeFile(tampered, JSON.stringify(duplicate));
    locks[url(release)] = tampered;
    await write('.starter-origin.json', { ...multiHop, mode: 'reconstructed' });
    refuse('duplicate-in-' + release);
    locks[url(release)] = path;
  }
  await write('.starter-origin.json', multiHop);
  const intermediateLock = locks[url(previous)]!;
  locks[url(previous)] = effectiveLock;
  await t.test('wrong intermediate lock', () => { refuse('wrong-intermediate-lock'); });
  locks[url(previous)] = intermediateLock;
  await write('.starter-origin.json', { ...multiHop, mode: 'reconstructed', reason: 'historical lock', lockfileSha256: 'b'.repeat(64) });
  const reconstructed = invoke('reconstructed');
  assert.equal(reconstructed.status, 0, reconstructed.stderr);
  assert.equal(origin('reconstructed').mode, 'reconstructed');
  await write('.starter-origin.json', { ...original, profile: 'skeleton' });
  refuse('second-skeleton');
  await write('.starter-origin.json', { ...original, mode: 'candidate' });
  const candidate = refuse('candidate');
  assert.match(candidate, /keep the full application/iu);
  assert.doesNotMatch(candidate, /carrier request/u);
  assert.equal(fresh.stderr.match(/carrier request/gu)?.length, 2);
  assert.equal(result.stderr.match(/carrier request/gu)?.length, 4);
  await write('.starter-origin.json', { ...parentUpgrade, sourceRevision });
  refuse('wrong-parent-revision');
  await write('.starter-origin.json', { ...original, sourceRevision: 'a'.repeat(40) });
  refuse('wrong-revision');
  await write('.starter-origin.json', { ...original, lockfileSha256: undefined });
  refuse('missing-lock-digest');
  await write('.starter-origin.json', { ...original, lockfileSha256: 'b'.repeat(64) });
  refuse('wrong-lock-digest');
  await write('.starter-origin.json', { ...original, contentSha256: 'invalid' });
  refuse('invalid-content-digest');
  await write('.starter-origin.json', { ...original, pendingUpgrade: transition });
  refuse('pending');
  await write('.starter-origin.json', { ...original, sourceRevision: 'invalid' });
  refuse('invalid');
  await write('.starter-origin.json', original);
  await write('package-lock.json', { lockfileVersion: 3, packages: {} });
  refuse('incomplete');
  for (const [label, integrity] of [['missing-integrity', undefined], ['wrong-integrity', prior.packages[0].integrity]] as const) {
    await write('package-lock.json', { lockfileVersion: 3, packages: { ...packages,
      [core]: { ...packages[core] as object, integrity } } });
    refuse(label);
  }
  await write('package-lock.json', { lockfileVersion: 3, packages });
  const first = current.packages[0];
  current.packages[0] = current.packages[1];
  refuse('duplicate-carrier-package');
  current.packages[0] = first;
  await write('templates/owned-client/manifest.json', {});
  refuse('drift');
});

test('a skeleton takes a store brief and reads it from its own file', async t => {
  await mkdir(join(starterRoot, '.context'), { recursive: true });
  const scratch = await mkdtemp(join(starterRoot, '.context/skeleton-brief-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });
  // An upgraded skeleton has no brief file, so no managed file may depend on it.
  assert.equal(existsSync(join(target, '_managed/owned/brief.ts')), false);
  await writeFile(join(target, 'brief.json'), JSON.stringify({
    format: 'openlup.brief/v1', store: { id: 'northleaf', mode: 'test_store' },
    brand: { name: 'Northleaf', strapline: 'Text', description: 'Text', supportEmail: 'help@northleaf.example',
      colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' }, hero: { alt: 'Text', title: 'Text', body: 'Text' } },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    products: [{ slug: 'shaker', sku: 'SHAKER-1', name: 'Shaker', description: 'Text', details: 'Text', contents: '1 bottle', price: '12.00',
      subscribable: false, stock: 4, netWeightG: 180 }],
    shipping: { flat: '5.00' }, tax: { mode: 'not_calculated_test_only' },
    providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' }, target: { kind: 'local' },
  }));
  const node = (source: string) => execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', source], { cwd: target, encoding: 'utf8' });
  node("const { prepareBrief } = await import('./_managed/installation/brief.ts'); await (await prepareBrief('.', 'brief.json')).apply();");
  assert.deepEqual(JSON.parse(node("const { configurations } = await import('./owned/store.config.ts'); process.stdout.write(JSON.stringify(Object.values(configurations).map(({ id, mode, offer }) => [id, mode, offer.products.map(item => item.sku)])));")),
    [['northleaf', 'test_store', ['SHAKER-1']]]);
});

test('an upgraded 1.23.0 thin-skeleton brief store resolves root owned/brief.ts providers and refuses unbound external payments zero-I/O', async t => {
  await mkdir(join(starterRoot, '.context'), { recursive: true });
  const scratch = await mkdtemp(join(starterRoot, '.context/skeleton-brief-123-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });
  assert.equal(existsSync(join(target, '_managed/owned/brief.ts')), false);
  assert.equal(existsSync(join(target, 'owned/brief.ts')), true);

  const briefIdentity = '0000000000000001';
  const legacyBrief = {
    format: 'openlup.brief/v1',
    store: { id: 'northleaf', mode: 'test_store' },
    brand: {
      name: 'Northleaf', strapline: 'Daily goods', description: 'A small team.', supportEmail: 'help@northleaf.example',
      colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' },
      hero: { alt: 'Bottles', title: 'Feel steady', body: 'Pick a routine.' },
    },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    products: [{
      slug: 'shaker', sku: 'SHAKER-1', name: 'Shaker', description: 'Text', details: 'Text',
      contents: '1 bottle', priceMinor: 1200, subscribable: false, stock: 4, netWeightG: 180, gtin: '0000000000017',
    }],
    shipping: { flatMinor: 500 },
    tax: { mode: 'not_calculated_test_only' },
    providers: { payments: referenceCardProvider, email: 'capture', tax: 'none', shipping: 'manual' },
    target: { kind: 'local' },
  };
  await writeFile(join(target, 'owned/brief.ts'), `import type { StoreBrief } from '@openlup/platform/lifecycle';\n\n`
    + `export const hasBrief: boolean = true;\n`
    + `export const brief: StoreBrief | null = ${JSON.stringify(legacyBrief, null, 2)};\n`
    + `export const briefKey: string = '${briefIdentity}';\n`);

  // Strip briefProviders from skeleton owned/store.config.ts to simulate an untouched 1.23.0 skeleton store.
  const skelConfigPath = join(target, 'owned/store.config.ts');
  const skelConfigSource = await readFile(skelConfigPath, 'utf8');
  assert.ok(skelConfigSource.includes('briefProviders:'), 'skeleton store.config.ts contains briefProviders projection');
  await writeFile(skelConfigPath, skelConfigSource.replace(/^\s*briefProviders:\s*\{[^}]*\},\n/mu, ''));

  const stdout = execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    const { selectConfiguration } = await import('./owned/store.config.ts');
    const { resolveEffectiveBriefProviders } = await import('./_managed/host/native-composition.ts');
    const { runScheduledRenewal } = await import('./_managed/host/scheduled-renewal.ts');
    const cfg = selectConfiguration();
    const providers = await resolveEffectiveBriefProviders(cfg);
    const renewal = await runScheduledRenewal('postgresql://unreachable.invalid:1/none', cfg);
    process.stdout.write(JSON.stringify({ soleStore: cfg.soleStore, briefProviders: cfg.briefProviders ?? null, providers, renewal }));
  `], { cwd: target, encoding: 'utf8' });
  const outcome = JSON.parse(stdout) as {
    soleStore: string;
    briefProviders: unknown;
    providers: { payments: string; email: string; tax: string; shipping: string } | null;
    renewal: { kind?: string; code?: string };
  };
  assert.equal(outcome.soleStore, briefIdentity);
  assert.equal(outcome.briefProviders, null);
  assert.deepEqual(outcome.providers, { payments: referenceCardProvider, email: 'capture', tax: 'none', shipping: 'manual' });
  assert.equal(outcome.renewal.kind, 'refused');
  assert.equal(outcome.renewal.code, 'starter_payment_provider_unbound');
});

// Per setting, an edit that a merchant makes at the place the settings commands name: text in that section, or a field of the brief.
const settingEdits: Record<string, readonly [from: string, to: string] | ((brief: ReturnType<typeof settingsBrief>) => void)> = {
  'checkout.initialPaymentWindow': ['initialTimeoutSeconds: 7200', 'initialTimeoutSeconds: 7260'],
  'checkout.recoveryLinkPolicy': ['operatorLifetimeMs: 86400000', 'operatorLifetimeMs: 86300000'],
  'checkout.waveWindows': ['checkoutSeconds: 86400', 'checkoutSeconds: 86300'],
  checkout_recovery_reminders: ["stage: 'gentle', afterHours: 24", "stage: 'gentle', afterHours: 25"],
  'commerce.returnReasons': ["code: 'damaged'", "code: 'broken'"],
  inventory_renewal_protection: ['renewalProtectionDays: 14', 'renewalProtectionDays: 15'],
  'legal.returnsDays': ['returnsDays: 14', 'returnsDays: 21'],
  market: brief => { brief.market.timezone = 'America/Chicago'; },
  'offer.bundleSales': ["layout: 'cards',", "layout: 'cards', bundleSales: false,"],
  'offer.freeShippingFromMinor': brief => { brief.shipping.freeFrom = '60.00'; },
  'offer.independentRenewals': ["layout: 'cards',", "layout: 'cards', purchaseSelectionVersion: 2, independentRenewals: true,"],
  'offer.maxUnits': ['maxUnits: 12', 'maxUnits: 11'],
  'offer.minUnits': ['minUnits: 1', 'minUnits: 2'],
  'offer.purchaseSelectionVersion': ["layout: 'cards',", "layout: 'cards', purchaseSelectionVersion: 2,"],
  'offer.savedCartDays': ["layout: 'cards',", "layout: 'cards', savedCartDays: 9,"],
  'offer.shippingMinor': brief => { brief.shipping.flat = '6.00'; },
  'offer.subscriptionDiscountBps': brief => { brief.plans.discountPercent = '11'; },
  'offer.subscriptionRoundingQuantumMinor': ['subscriptionRoundingQuantumMinor: 1', 'subscriptionRoundingQuantumMinor: 5'],
  'orderControls.holdReasons': [/* one reason less */ "      { code: 'manual_support', label: { en: 'Manual support', pl: 'Obsługa ręczna' } },\n", ''],
  'pricing.minimumProductPayableMinor': ['minimumProductPayableMinor: 1', 'minimumProductPayableMinor: 2'],
  'purchase.attemptLimits': ['maxPerRequester: 36', 'maxPerRequester: 37'],
  'purchase.contact': ["acquisitionSource: 'store'", "acquisitionSource: 'other'"],
  'purchase.deliveryAlignment': ['reservationMinutes: 30', "deliveryAlignment: 'auto_align', reservationMinutes: 30"],
  'purchase.reservationMinutes': ['reservationMinutes: 30', 'reservationMinutes: 31'],
  'purchase.tax.vatRateBps': ['vatRateBps: 0', 'vatRateBps: 800'],
  'quote.acquisition.graduationCadenceDays': brief => { brief.plans.defaultCadenceDays = 60; },
  'renewal.enabled': ['demoSubscriptionCare(), enabled: false', 'demoSubscriptionCare(), enabled: true'],
  'renewal.notices.localePolicy': ['countryLocales: {}', "countryLocales: { US: 'en' }"],
  'renewal.recovery': ['activeGraceSeconds: 21600', 'activeGraceSeconds: 21601'],
  'renewal.retryBackoffHours': ['retryBackoffHours: [24, 48, 72]', 'retryBackoffHours: [24, 48, 96]'],
  'renewal.retryMaxAgeHours': ['retryMaxAgeHours: 72', 'retryMaxAgeHours: 96'],
  'renewal.usSaleRetry': ['usSaleRetry: false', 'usSaleRetry: true'],
  'renewal.subscriptionCare.actions': ["'skip', 'slide', 'order_now'", "'skip', 'order_now'"],
  'renewal.subscriptionCare.notices': ['atRiskMaxDays: 5', 'atRiskMaxDays: 6'],
  'renewal.subscriptionCare.pausePresets': ["'2_weeks', '1_month', 'indefinite'", "'2_weeks', '1_month'"],
  'renewal.subscriptionCare.recovered.windowSeconds': ['windowSeconds: 172800', 'windowSeconds: 172801'],
  'renewal.subscriptionCare.retention': ["defaultOffer: 'pause'", "defaultOffer: 'skip'"],
  'renewal.subscriptionCare.terms': ['pauseDays: 14', 'pauseDays: 15'],
  'returns.reasons': ["code: 'damaged'", "code: 'broken'"],
  'subscriptionCreation.editWindowHours': ['editWindowHours: 72', 'editWindowHours: 48'],
  'subscriptionEditing.sizedPreferences': ['factor: 0.5', 'factor: 0.6'],
  'subscriptionOffers.deliveryCycles': brief => { brief.plans.cadencesDays = [30, 60, 90]; },
  subscription_minimum_base_units: ['minimumBaseUnits: 1', 'minimumBaseUnits: 2'],
  subscription_sized_intro_phase: ['fixedThroughCycle: 2, graduationCycle: 3', 'fixedThroughCycle: 3, graduationCycle: 4'],
  'subscriptions.lifecycleNoticeRetryBudget': ['maxAttempts: 6', 'maxAttempts: 7'],
  'subscriptions.rescheduleTimeZone': brief => { brief.market.timezone = 'America/Chicago'; },
  'subscriptions.retrySchedule': ['retryBackoffHours: [24, 48, 72]', 'retryBackoffHours: [24, 48, 96]'],
};
// The brief accepts only English, so no edit can prove the place of this setting.
const settingsNotProven = ['market.localePolicy'];

const settingsBrief = () => ({
  format: 'openlup.brief/v1', store: { id: 'northleaf', mode: 'test_store' },
  brand: { name: 'Northleaf', strapline: 'Text', description: 'Text', supportEmail: 'help@northleaf.example',
    colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' }, hero: { alt: 'Text', title: 'Text', body: 'Text' } },
  market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
  products: [{ slug: 'leaf', sku: 'LEAF-1', name: 'Leaf', description: 'Text', details: 'Text', contents: '1 bag', price: '12.00',
    subscribable: true, stock: 4, netWeightG: 180 }],
  plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountPercent: '10' },
  shipping: { flat: '5.00', freeFrom: '50.00' }, tax: { mode: 'not_calculated_test_only' },
  providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' }, target: { kind: 'local' },
});

test('an edit at the place that the settings commands name changes each setting of a store from a brief, in both layouts', async t => {
  await mkdir(join(starterRoot, '.context'), { recursive: true });
  const scratch = await mkdtemp(join(starterRoot, '.context/settings-places-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const workerSource = `
    import { writeSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { createInterface } from 'node:readline';
    import { pathToFileURL } from 'node:url';
    const storeUrl = pathToFileURL(process.cwd() + '/').href;
    let gen = 0;
    registerHooks({
      resolve(specifier, ctx, next) {
        const res = next(specifier, ctx);
        if (res.url.startsWith(storeUrl) && !res.url.includes('/node_modules/')) {
          const url = new URL(res.url);
          url.searchParams.set('gen', String(gen));
          return { ...res, url: url.href };
        }
        return res;
      },
    });
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      gen += 1;
      const req = JSON.parse(line);
      try {
        if (req.op === 'apply') {
          const { prepareBrief } = await import(req.managed + '/installation/brief.ts');
          await (await prepareBrief('.', 'brief.json')).apply();
          writeSync(3, JSON.stringify({ id: req.id, ok: true }) + '\\n');
        } else if (req.op === 'settings') {
          const { createSettingsBindings } = await import(req.managed + '/owned/settings-host.ts');
          writeSync(3, JSON.stringify({ id: req.id, ok: true, value: createSettingsBindings({}).file.entries }) + '\\n');
        } else {
          writeSync(3, JSON.stringify({ id: req.id, ok: false, error: 'Unknown worker op: ' + String(req.op) }) + '\\n');
        }
      } catch (error) {
        writeSync(3, JSON.stringify({ id: req.id, ok: false, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }) + '\\n');
      }
    }
  `;
  await Promise.all(['full', 'skeleton'].map(async layout => {
    const store = join(scratch, layout), managed = layout === 'skeleton' ? './_managed' : '.';
    await promisify(execFile)(process.execPath, [resolve(starterRoot, 'extract.mjs'), store, ...(layout === 'skeleton' ? ['--skeleton'] : [])]);
    const worker = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', workerSource], {
      cwd: store,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    let nextId = 0;
    let stderr = '';
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    worker.stderr?.setEncoding('utf8');
    worker.stderr?.on('data', chunk => { stderr += chunk; });
    const ipc = createInterface({ input: worker.stdio[3] as NodeJS.ReadableStream, crlfDelay: Infinity });
    ipc.on('line', line => {
      if (!line) return;
      const msg = JSON.parse(line) as { id: number; ok: boolean; value?: unknown; error?: string };
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.ok) waiter.resolve(msg.value);
      else waiter.reject(new Error(msg.error ?? 'settings worker failed'));
    });
    const failPending = (reason: string) => {
      for (const [id, waiter] of pending) {
        pending.delete(id);
        waiter.reject(new Error(`${reason}${stderr ? `: ${stderr}` : ''}`));
      }
    };
    worker.once('error', error => failPending(error.message));
    worker.once('close', (code, signal) => failPending(`settings worker exited (${signal ?? code})`));
    const callWorker = (op: 'apply' | 'settings') => new Promise<unknown>((resolvePromise, rejectPromise) => {
      const id = ++nextId;
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      worker.stdin?.write(JSON.stringify({ id, op, managed }) + '\n');
    });
    const closeWorker = () => {
      ipc.close();
      worker.stdin?.end();
      if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGTERM');
    };
    t.after(closeWorker);
    try {
      const noBrief = await readFile(join(store, 'owned/brief.ts'), 'utf8');
      const apply = async (brief: ReturnType<typeof settingsBrief>) => {
        await writeFile(join(store, 'owned/brief.ts'), noBrief);
        await writeFile(join(store, 'brief.json'), JSON.stringify(brief));
        await callWorker('apply');
      };
      interface Setting { value?: unknown; location?: { file: string; symbol: string } }
      const settings = async () => await callWorker('settings') as Record<string, Setting>;
      await apply(settingsBrief());
      const before = Object.entries(await settings()).filter(([, { location }]) => location);
      assert.deepEqual(before.map(([key]) => key).sort(), [...Object.keys(settingEdits), ...settingsNotProven].sort(), 'each setting with a place has an edit');
      for (const [key, { value, location }] of before) {
        const edit = settingEdits[key], { file, symbol } = location!, name = `${layout} ${key}: ${file} ${symbol}`;
        if (!edit) continue;
        assert.equal(typeof edit === 'function', file === 'your store brief', name);
        const path = join(store, file === 'your store brief' ? 'owned/brief.ts' : file), original = await readFile(path, 'utf8');
        if (typeof edit === 'function') {
          const brief = settingsBrief();
          edit(brief);
          await apply(brief);
        } else {
          // Only text of the named section may change. Without a section it is the module of that name, or the whole file.
          const marker = `// --- ${/\(section (.+)\)$/u.exec(symbol)?.[1] ?? file} ---\n`, start = Math.max(original.indexOf(marker), 0);
          assert.equal(symbol.includes('(section ') && !original.includes(marker), false, name);
          const end = original.indexOf('\n// --- owned/', start + marker.length), section = original.slice(start, end < 0 ? undefined : end);
          assert.ok(section.includes(edit[0]), `${name} has the text to edit`);
          await writeFile(path, original.slice(0, start) + section.replace(edit[0], edit[1]) + (end < 0 ? '' : original.slice(end)));
        }
        assert.notDeepEqual((await settings())[key]!.value, value, `${name} has an effect`);
        await writeFile(path, original);
      }
    } finally {
      closeWorker();
    }
  }));
});
